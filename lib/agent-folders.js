"use strict";

/**
 * Pasta de cliente do varejo pedida pelo agente do WhatsApp (2026-11-30): o ERP
 * decide o nome e se deve criar; aqui só se cria, e só uma coisa: uma pasta
 * nova, vazia, no primeiro nível da raiz VAREJO ("Clientes pedido parcial").
 *
 * Regras:
 *   - nome simples (sem separador, sem ".."), e não pode ser nome de pasta
 *     excluída (anos, meses, `_CORTES`);
 *   - o destino tem de ficar dentro da raiz VAREJO;
 *   - se já existe algo com esse nome (o Windows não diferencia maiúsculas),
 *     não cria nem mexe: devolve JA_EXISTIA;
 *   - `mkdir` sem `recursive`: nunca cria a raiz nem pasta intermediária.
 *
 * Laço separado do sync de pastas, como o do envio para corte: erro aqui não
 * conta no circuit breaker que para o sync dos clientes.
 */

const fs = require("fs/promises");
const path = require("path");
const { isInside, isPlainName, post, exists } = require("./cut-sends");

const CLAIM_TIMEOUT_MS = 45_000; // o ERP segura a pergunta ~25 s
const RESULT_TIMEOUT_MS = 30_000;
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;

function varejoRoot(config) {
  const r = (config.roots || []).find((x) => x.sourceType === "VAREJO");
  return r ? r.path : null;
}

/** Cria a pasta pedida. Devolve `{ status: CRIADA|JA_EXISTIA|ERRO, rootPath?, error? }`. */
async function createOne(job, config) {
  const root = varejoRoot(config);
  try {
    if (!root) throw new Error("raiz VAREJO não configurada no indexador");
    const name = String(job.folderName || "").trim();
    if (!isPlainName(name) || /[. ]$/.test(name)) throw new Error("nome de pasta inválido");
    const excluded = (config.excludedFolders || [])
      .filter((e) => e.sourceType === "VAREJO")
      .some((e) => String(e.folderName).toLowerCase() === name.toLowerCase());
    if (excluded) throw new Error("nome de pasta excluída do indexador");

    const rstat = await fs.stat(root).catch(() => null);
    if (!rstat || !rstat.isDirectory()) throw new Error(`raiz não acessível: ${root}`);

    const target = path.join(root, name);
    if (!isInside(target, root) || path.dirname(path.resolve(target)) !== path.resolve(root)) {
      throw new Error("destino fora da raiz VAREJO");
    }
    if (await exists(target)) return { status: "JA_EXISTIA", rootPath: root };
    try {
      await fs.mkdir(target);
    } catch (e) {
      if (e && e.code === "EEXIST") return { status: "JA_EXISTIA", rootPath: root };
      throw e;
    }
    return { status: "CRIADA", rootPath: root };
  } catch (e) {
    return { status: "ERRO", error: String((e && e.message) || e).slice(0, 900) };
  }
}

/** Laço: pergunta ao ERP, cria, devolve. Relê a config a cada volta. */
function startAgentFolderLoop({ readConfig, log }) {
  let stopped = false;
  let backoff = BACKOFF_MIN_MS;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  (async () => {
    let announced = null;
    while (!stopped) {
      let config;
      try {
        config = await readConfig();
      } catch (e) {
        log("error", `[pasta] config ilegível: ${e.message}`);
        await sleep(BACKOFF_MAX_MS);
        continue;
      }
      const enabled = !!(config.agentFolders !== false && varejoRoot(config) && config.erpApiUrl && config.apiKey);
      if (announced !== enabled) {
        log("info", `[pasta] Pastas pedidas pelo agente: ${enabled ? varejoRoot(config) : "(desligado)"}`);
        announced = enabled;
      }
      if (!enabled) {
        await sleep(60_000);
        continue;
      }

      try {
        const { job } = await post(config, "/indexer/agent-folders/claim", {}, CLAIM_TIMEOUT_MS);
        backoff = BACKOFF_MIN_MS;
        if (!job) continue;

        const r = await createOne(job, config);
        log(r.status === "ERRO" ? "warn" : "info", `[pasta] ${r.status} ${job.folderName}${r.error ? ` — ${r.error}` : ""}`);
        for (let attempt = 1; ; attempt++) {
          try {
            await post(config, `/indexer/agent-folders/${encodeURIComponent(job.id)}/result`, r, RESULT_TIMEOUT_MS);
            break;
          } catch (e) {
            log("warn", `[pasta] resultado de ${job.folderName} não entregue (${attempt}): ${e.message}`);
            if (attempt >= 10) break; // o ERP devolve o pedido à fila depois de 10 min (e aí vem JA_EXISTIA)
            await sleep(Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * attempt));
          }
        }
      } catch (e) {
        log("warn", `[pasta] ERP indisponível: ${e.message} — nova tentativa em ${Math.round(backoff / 1000)} s`);
        await sleep(backoff);
        backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
      }
    }
  })();

  return () => {
    stopped = true;
  };
}

module.exports = { startAgentFolderLoop, createOne };
