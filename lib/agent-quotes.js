"use strict";

/**
 * Orçamento de DXF de cliente pedido pelo agente do WhatsApp (2026-12-01): o ERP
 * diz qual arquivo e qual material; aqui se roda o nesting calibrado
 * (`orcamento\orcar.py`, cópia do nesting_budget) onde o arquivo está, e o JSON
 * volta para o ERP.
 *
 * Regras:
 *   - só lê arquivo .dxf de dentro de uma raiz de clientes, nunca de `_CORTES`
 *     (mesmo `resolveSource` do envio para corte);
 *   - um orçamento por vez (o nesting ocupa um núcleo por 5–60 s);
 *   - teto de tempo por cálculo; estourou, devolve erro e segue.
 *
 * Laço separado do sync, como o das pastas: erro aqui não para o indexador.
 */

const path = require("path");
const os = require("os");
const fs = require("fs/promises");
const { execFile } = require("child_process");
const { isInside, post, exists } = require("./cut-sends");

const CLAIM_TIMEOUT_MS = 45_000; // o ERP segura a pergunta ~25 s
const RESULT_TIMEOUT_MS = 30_000;
const CALC_TIMEOUT_MS = 4 * 60_000;
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_CONTENT_BYTES = 6 * 1024 * 1024;

function quoteDir(config) {
  return config.quoteDir || path.join(__dirname, "..", "orcamento");
}

function pythonOf(config) {
  return config.quotePython || path.join(quoteDir(config), "venv", "Scripts", "python.exe");
}

/** Caminho do DXF, só se estiver numa raiz de clientes e fora de `_CORTES`. */
function resolveCustomerFile(sourcePath, config) {
  const p = path.resolve(String(sourcePath || ""));
  if (path.extname(p).toLowerCase() !== ".dxf") throw new Error("não é .dxf");
  const ok = (config.roots || []).some((r) => isInside(p, r.path));
  if (!ok) throw new Error("arquivo fora das pastas de clientes");
  if (config.cutsRoot && isInside(p, config.cutsRoot)) throw new Error("arquivo dentro de _CORTES");
  return p;
}

/** Roda o orcar.py. Devolve o JSON dele, ou `{ ok: false, erro }`. */
function runQuote(file, material, thickness, config) {
  return new Promise((resolve) => {
    execFile(
      pythonOf(config),
      [path.join(quoteDir(config), "orcar.py"), file, String(material), String(thickness)],
      { timeout: CALC_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, cwd: quoteDir(config) },
      (err, stdout) => {
        const linha = String(stdout || "").trim().split(/\r?\n/).pop() || "";
        try {
          return resolve(JSON.parse(linha));
        } catch {
          const motivo = err && err.killed ? "tempo esgotado no cálculo" : (err && err.message) || "saída inválida";
          return resolve({ ok: false, erro: String(motivo).slice(0, 400) });
        }
      },
    );
  });
}

/**
 * DXF que o cliente mandou na conversa e ainda não está em pasta nenhuma
 * (2026-12-09): o conteúdo vem na fila, é gravado num temporário FORA das
 * pastas da empresa, orçado e apagado.
 */
async function quoteFromContent(job, config) {
  const content = Buffer.from(String(job.contentBase64 || ""), "base64");
  if (content.length === 0) return { ok: false, erro: "conteúdo vazio" };
  if (content.length > MAX_CONTENT_BYTES) return { ok: false, erro: "arquivo grande demais" };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "metalflow-orcamento-"));
  const file = path.join(dir, "arquivo.dxf");
  try {
    await fs.writeFile(file, content, { flag: "wx" });
    return await runQuote(file, job.material, job.thickness, config);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function quoteOne(job, config) {
  try {
    if (job.contentBase64) return await quoteFromContent(job, config);
    const file = resolveCustomerFile(job.sourcePath, config);
    if (!(await exists(file))) return { ok: false, erro: "arquivo não encontrado no servidor" };
    return await runQuote(file, job.material, job.thickness, config);
  } catch (e) {
    return { ok: false, erro: String((e && e.message) || e).slice(0, 400) };
  }
}

/** Laço: pergunta ao ERP, calcula, devolve. Relê a config a cada volta. */
function startAgentQuoteLoop({ readConfig, log }) {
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
        log("error", `[orcamento] config ilegível: ${e.message}`);
        await sleep(BACKOFF_MAX_MS);
        continue;
      }
      const enabled = !!(
        config.agentQuotes !== false &&
        config.erpApiUrl &&
        config.apiKey &&
        (await exists(pythonOf(config)))
      );
      if (announced !== enabled) {
        log("info", `[orcamento] Orçamentos do agente: ${enabled ? quoteDir(config) : "(desligado: falta o Python do orçamento)"}`);
        announced = enabled;
      }
      if (!enabled) {
        await sleep(60_000);
        continue;
      }

      try {
        const { job } = await post(config, "/indexer/agent-quotes/claim", {}, CLAIM_TIMEOUT_MS);
        backoff = BACKOFF_MIN_MS;
        if (!job) continue;

        const t0 = Date.now();
        const r = await quoteOne(job, config);
        const nome = job.contentBase64 ? `(da conversa) ${job.fileName || "arquivo.dxf"}` : path.basename(String(job.sourcePath || ""));
        log(
          r.ok ? "info" : "warn",
          `[orcamento] ${nome} ${job.material} ${job.thickness}: ${r.ok ? `R$ ${r.preco_cartao} (${r.por_chapa}/chapa)` : r.erro} em ${Math.round((Date.now() - t0) / 1000)} s`,
        );
        for (let attempt = 1; ; attempt++) {
          try {
            await post(config, `/indexer/agent-quotes/${encodeURIComponent(job.id)}/result`, r, RESULT_TIMEOUT_MS);
            break;
          } catch (e) {
            log("warn", `[orcamento] resultado de ${nome} não entregue (${attempt}): ${e.message}`);
            if (attempt >= 10) break; // o ERP devolve o pedido à fila depois de 10 min
            await sleep(Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * attempt));
          }
        }
      } catch (e) {
        log("warn", `[orcamento] ERP indisponível: ${e.message} — nova tentativa em ${Math.round(backoff / 1000)} s`);
        await sleep(backoff);
        backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
      }
    }
  })();

  return () => {
    stopped = true;
  };
}

module.exports = { startAgentQuoteLoop, quoteOne, resolveCustomerFile };
