"use strict";

/**
 * Arquivo que o cliente mandou pelo WhatsApp, gravado na pasta dele (2026-12-09):
 * o ERP diz a pasta, o nome e o conteúdo; aqui só se grava, e só uma coisa: um
 * arquivo novo no primeiro nível de uma pasta de cliente que já existe na raiz
 * VAREJO ("Clientes pedido parcial").
 *
 * Regras:
 *   - pasta e arquivo com nome simples (sem separador, sem ".."); só .dxf, .pdf e .svg;
 *   - a pasta do cliente tem de existir (não se cria pasta aqui) e não pode ser
 *     pasta excluída (anos, meses, `_CORTES`);
 *   - nunca grava por cima: se o nome já existe com o mesmo conteúdo, JA_EXISTIA;
 *     com outro conteúdo, o novo ganha " (2)", " (3)"...;
 *   - o conteúdo recebido tem de bater com o sha256 que o ERP mandou;
 *   - gravação com `wx` (falha se o arquivo aparecer no meio).
 *
 * Laço separado do sync, como o das pastas: erro aqui não para o indexador.
 */

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { isInside, isPlainName, withSuffix, post } = require("./cut-sends");

const CLAIM_TIMEOUT_MS = 45_000; // o ERP segura a pergunta ~25 s
const RESULT_TIMEOUT_MS = 30_000;
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_SUFFIX = 20;
const MAX_BYTES = 6 * 1024 * 1024;
const EXTENSIONS = new Set([".dxf", ".pdf", ".svg"]);

function varejoRoot(config) {
  const r = (config.roots || []).find((x) => x.sourceType === "VAREJO");
  return r ? r.path : null;
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** Pasta de trabalho do desenhista: `config.designerFolder`, ou "Tarefas Thiago" ao lado da raiz VAREJO. */
function designerFolder(config) {
  if (config.designerFolder) return String(config.designerFolder);
  const root = varejoRoot(config);
  return root ? path.join(path.dirname(path.resolve(root)), "Tarefas Thiago") : null;
}

const plain = (t) =>
  String(t || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/**
 * Desenho pronto do desenhista (2026-12-11): o ERP diz só um nome (ou parte dele, ex.: "AF-001"); aqui se acha
 * o arquivo no PRIMEIRO nível da pasta de trabalho do desenhista e se devolve nome e conteúdo. Só leitura lá:
 * o arquivo é copiado, nunca movido. Nome igual vale mais que nome parecido; DXF vale mais que PDF/SVG.
 */
async function readDesignerFile(sourceName, config) {
  const dir = designerFolder(config);
  if (!dir) throw new Error("pasta do desenhista não configurada no indexador");
  const alvo = plain(sourceName);
  if (!alvo || alvo.length < 3 || /[\\/]/.test(sourceName) || alvo.includes("..")) throw new Error("nome de desenho inválido");
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && EXTENSIONS.has(path.extname(e.name).toLowerCase()) && isPlainName(e.name))
    .map((e) => e.name);
  const noExt = (n) => n.slice(0, n.length - path.extname(n).length);
  const preferDxf = (l) => {
    const d = l.filter((n) => path.extname(n).toLowerCase() === ".dxf");
    return d.length ? d : l;
  };
  let found = preferDxf(files.filter((n) => plain(n) === alvo || plain(noExt(n)) === alvo));
  if (found.length === 0) found = preferDxf(files.filter((n) => plain(n).includes(alvo)));
  if (found.length === 0) {
    // Para o agente enxergar o que há pronto: os mais recentes da pasta
    const recent = [];
    for (const n of files) recent.push({ n, t: (await fs.stat(path.join(dir, n)).catch(() => null))?.mtimeMs || 0 });
    recent.sort((a, b) => b.t - a.t);
    throw new Error(
      `nenhum desenho com "${sourceName}" na pasta do desenhista. Mais recentes lá: ${recent.slice(0, 15).map((x) => x.n).join(" | ") || "(nenhum)"}`,
    );
  }
  if (found.length > 1) throw new Error(`mais de um desenho bate com "${sourceName}": ${found.slice(0, 8).join(" | ")}`);
  const full = path.join(dir, found[0]);
  if (path.dirname(path.resolve(full)) !== path.resolve(dir)) throw new Error("desenho fora da pasta do desenhista");
  const st = await fs.stat(full);
  if (st.size > MAX_BYTES) throw new Error("arquivo grande demais");
  return { fileName: found[0], content: await fs.readFile(full) };
}

const ARCHIVE_FOLDER = "_ANTIGOS";

/**
 * Arrumação na pasta do cliente (2026-12-11, só em caso específico e com orientação da loja):
 *   RENOMEAR: troca o nome de um arquivo do primeiro nível da pasta (mesma extensão; nunca por cima de outro);
 *   ARQUIVAR: move o arquivo para a subpasta `_ANTIGOS` da própria pasta do cliente (é o "apagar" daqui: nada
 *   é excluído de verdade; nome repetido lá ganha " (2)").
 */
async function organizeOne(job, config) {
  const root = varejoRoot(config);
  try {
    if (!root) throw new Error("raiz VAREJO não configurada no indexador");
    const op = String(job.operation || "");
    const folderName = String(job.folderName || "").trim();
    const sourceName = String(job.sourceName || "").trim();
    const fileName = String(job.fileName || "").trim();
    for (const n of [folderName, sourceName, fileName]) {
      if (!isPlainName(n) || /[. ]$/.test(n)) throw new Error("nome inválido");
    }
    if (!EXTENSIONS.has(path.extname(sourceName).toLowerCase())) throw new Error("tipo de arquivo não aceito");
    if (path.extname(fileName).toLowerCase() !== path.extname(sourceName).toLowerCase()) throw new Error("a extensão não pode mudar");
    const excluded = (config.excludedFolders || [])
      .filter((e) => e.sourceType === "VAREJO")
      .some((e) => String(e.folderName).toLowerCase() === folderName.toLowerCase());
    if (excluded) throw new Error("pasta excluída do indexador");
    const folder = path.join(root, folderName);
    if (!isInside(folder, root) || path.dirname(path.resolve(folder)) !== path.resolve(root)) throw new Error("pasta fora da raiz VAREJO");
    const source = path.join(folder, sourceName);
    if (path.dirname(path.resolve(source)) !== path.resolve(folder)) throw new Error("origem fora da pasta do cliente");
    const sst = await fs.stat(source).catch(() => null);
    if (!sst || !sst.isFile()) throw new Error(`arquivo não existe na pasta do cliente: ${sourceName}`);

    if (op === "RENOMEAR") {
      if (fileName.toLowerCase() === sourceName.toLowerCase()) throw new Error("o nome novo é igual ao atual");
      const target = path.join(folder, fileName);
      if (path.dirname(path.resolve(target)) !== path.resolve(folder)) throw new Error("destino fora da pasta do cliente");
      if (await fs.stat(target).catch(() => null)) throw new Error(`já existe um arquivo chamado ${fileName} na pasta`);
      await fs.rename(source, target);
      const st = await fs.stat(target);
      return { status: "SALVO", savedName: fileName, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() };
    }
    if (op === "ARQUIVAR") {
      const dir = path.join(folder, ARCHIVE_FOLDER);
      await fs.mkdir(dir, { recursive: false }).catch((e) => (e && e.code === "EEXIST" ? null : Promise.reject(e)));
      for (let n = 1; n <= MAX_SUFFIX; n++) {
        const name = n === 1 ? sourceName : withSuffix(sourceName, n);
        const target = path.join(dir, name);
        if (path.dirname(path.resolve(target)) !== path.resolve(dir)) throw new Error("destino fora da pasta de antigos");
        if (await fs.stat(target).catch(() => null)) continue;
        await fs.rename(source, target);
        const st = await fs.stat(target);
        return { status: "SALVO", savedName: `${ARCHIVE_FOLDER}/${name}`, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() };
      }
      throw new Error(`já existem ${MAX_SUFFIX} arquivos com esse nome em ${ARCHIVE_FOLDER}`);
    }
    throw new Error("operação desconhecida");
  } catch (e) {
    return { status: "ERRO", error: String((e && e.message) || e).slice(0, 900) };
  }
}

/** Grava o arquivo pedido. Devolve `{ status: SALVO|JA_EXISTIA|ERRO, savedName?, sizeBytes?, modifiedAt?, error? }`. */
async function saveOne(job, config) {
  const root = varejoRoot(config);
  try {
    if (!root) throw new Error("raiz VAREJO não configurada no indexador");
    const folderName = String(job.folderName || "").trim();
    // Com `sourceName`, o conteúdo não vem do ERP: é o desenho pronto na pasta do desenhista
    const fromDesigner = job.sourceName ? await readDesignerFile(String(job.sourceName), config) : null;
    const fileName = fromDesigner ? fromDesigner.fileName : String(job.fileName || "").trim();
    if (!isPlainName(folderName) || /[. ]$/.test(folderName)) throw new Error("nome de pasta inválido");
    if (!isPlainName(fileName) || /[. ]$/.test(fileName)) throw new Error("nome de arquivo inválido");
    if (!EXTENSIONS.has(path.extname(fileName).toLowerCase())) throw new Error("tipo de arquivo não aceito");
    const excluded = (config.excludedFolders || [])
      .filter((e) => e.sourceType === "VAREJO")
      .some((e) => String(e.folderName).toLowerCase() === folderName.toLowerCase());
    if (excluded) throw new Error("pasta excluída do indexador");

    const content = fromDesigner ? fromDesigner.content : Buffer.from(String(job.contentBase64 || ""), "base64");
    if (content.length === 0) throw new Error("conteúdo vazio");
    if (content.length > MAX_BYTES) throw new Error("arquivo grande demais");
    if (!fromDesigner && (!job.sha256 || sha256(content) !== String(job.sha256).toLowerCase())) {
      throw new Error("conteúdo não confere com o que o ERP mandou");
    }

    const folder = path.join(root, folderName);
    if (!isInside(folder, root) || path.dirname(path.resolve(folder)) !== path.resolve(root)) {
      throw new Error("pasta fora da raiz VAREJO");
    }
    const fstat = await fs.stat(folder).catch(() => null);
    if (!fstat || !fstat.isDirectory()) throw new Error(`pasta do cliente não existe: ${folderName}`);

    for (let n = 1; n <= MAX_SUFFIX; n++) {
      const name = n === 1 ? fileName : withSuffix(fileName, n);
      const target = path.join(folder, name);
      if (path.dirname(path.resolve(target)) !== path.resolve(folder)) throw new Error("destino fora da pasta do cliente");
      const atual = await fs.readFile(target).catch((e) => (e && e.code === "ENOENT" ? null : Promise.reject(e)));
      if (atual) {
        if (sha256(atual) === sha256(content)) {
          const st = await fs.stat(target);
          return { status: "JA_EXISTIA", savedName: name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() };
        }
        continue; // mesmo nome, outro conteúdo: tenta o próximo sufixo
      }
      try {
        await fs.writeFile(target, content, { flag: "wx" });
      } catch (e) {
        if (e && e.code === "EEXIST") continue;
        throw e;
      }
      const st = await fs.stat(target);
      return { status: "SALVO", savedName: name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() };
    }
    throw new Error(`já existem ${MAX_SUFFIX} arquivos diferentes com esse nome na pasta`);
  } catch (e) {
    return { status: "ERRO", error: String((e && e.message) || e).slice(0, 900) };
  }
}

/** Laço: pergunta ao ERP, grava, devolve. Relê a config a cada volta. */
function startAgentFileLoop({ readConfig, log }) {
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
        log("error", `[arquivo] config ilegível: ${e.message}`);
        await sleep(BACKOFF_MAX_MS);
        continue;
      }
      const enabled = !!(config.agentFiles !== false && varejoRoot(config) && config.erpApiUrl && config.apiKey);
      if (announced !== enabled) {
        log("info", `[arquivo] Arquivos de cliente salvos pelo agente: ${enabled ? varejoRoot(config) : "(desligado)"}`);
        announced = enabled;
      }
      if (!enabled) {
        await sleep(60_000);
        continue;
      }

      try {
        const { job } = await post(config, "/indexer/agent-files/claim", {}, CLAIM_TIMEOUT_MS);
        backoff = BACKOFF_MIN_MS;
        if (!job) continue;

        const r = job.operation === "RENOMEAR" || job.operation === "ARQUIVAR" ? await organizeOne(job, config) : await saveOne(job, config);
        log(
          r.status === "ERRO" ? "warn" : "info",
          `[arquivo] ${r.status} ${job.folderName}\\${r.savedName || job.fileName}${r.error ? ` — ${r.error}` : ""}`,
        );
        for (let attempt = 1; ; attempt++) {
          try {
            await post(config, `/indexer/agent-files/${encodeURIComponent(job.id)}/result`, r, RESULT_TIMEOUT_MS);
            break;
          } catch (e) {
            log("warn", `[arquivo] resultado de ${job.fileName} não entregue (${attempt}): ${e.message}`);
            if (attempt >= 10) break; // o ERP devolve o pedido à fila depois de 10 min (e aí vem JA_EXISTIA)
            await sleep(Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * attempt));
          }
        }
      } catch (e) {
        log("warn", `[arquivo] ERP indisponível: ${e.message} — nova tentativa em ${Math.round(backoff / 1000)} s`);
        await sleep(backoff);
        backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
      }
    }
  })();

  return () => {
    stopped = true;
  };
}

module.exports = { startAgentFileLoop, saveOne, readDesignerFile, organizeOne };
