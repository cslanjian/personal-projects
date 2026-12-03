"use strict";
/* .eml 最小解析器（无依赖）：头部展开、RFC2047 主题解码、multipart 正文、编码处理 */
function unfoldHeaders(raw) {
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1] += " " + line.trim();
    else out.push(line);
  }
  return out;
}

function decodeRFC2047(s) {
  if (!s) return "";
  return s.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs, enc, data) => {
    try {
      let buf;
      if (enc.toLowerCase() === "b") buf = Buffer.from(data, "base64");
      else {
        buf = Buffer.from(
          data
            .replace(/_/g, " ")
            .replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))),
          "binary"
        );
      }
      return new TextDecoder(cs.toLowerCase()).decode(buf);
    } catch {
      return data;
    }
  });
}

function decodeBody(body, enc, cs) {
  try {
    let buf;
    if (/base64/i.test(enc || "")) buf = Buffer.from(body.replace(/\s+/g, ""), "base64");
    else if (/quoted-printable/i.test(enc || "")) {
      buf = Buffer.from(
        body
          .replace(/=\r?\n/g, "")
          .replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))),
        "binary"
      );
    } else buf = Buffer.from(body, "binary");
    try {
      return new TextDecoder((cs || "utf-8").toLowerCase()).decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  } catch {
    return body;
  }
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseEml(buffer) {
  const raw = buffer.toString("binary");
  const sep = raw.match(/\r?\n\r?\n/);
  const headEnd = sep ? raw.indexOf(sep[0]) : raw.length;
  const headRaw = raw.slice(0, headEnd);
  const bodyRaw = raw.slice(headEnd + (sep ? sep[0].length : 0));

  const headers = {};
  for (const line of unfoldHeaders(headRaw)) {
    const m = line.match(/^([\w-]+):\s*([\s\S]*)$/);
    if (m) headers[m[1].toLowerCase()] = m[2];
  }
  const from = fixMojibake(decodeRFC2047(headers["from"] || ""));
  const fromEmail = ((from.match(/<([^>]+)>/) || [null, from.trim()])[1] || "").trim();
  const subject = fixMojibake(decodeRFC2047(headers["subject"] || "").replace(/\s+/g, " ").trim());
  const messageId = (headers["message-id"] || "").replace(/[<>]/g, "").trim();
  let date = "";
  try {
    if (headers["date"]) date = new Date(headers["date"]).toISOString().slice(0, 10);
  } catch {}

  let text = "";
  const boundaryMatch = headRaw.match(/boundary="?([^"\r\n;]+)"?/i);
  if (boundaryMatch) {
    const b = boundaryMatch[1].trim();
    const parts = bodyRaw.split("--" + b);
    const plain = parts.find((p) => /content-type:\s*text\/plain/i.test(p));
    const html = parts.find((p) => /content-type:\s*text\/html/i.test(p));
    const pick = plain || html;
    if (pick) {
      const pm = pick.match(/\r?\n\r?\n([\s\S]*?)(?:\r?\n--|$)/);
      const enc = (pick.match(/content-transfer-encoding:\s*([\w-]+)/i) || [])[1];
      const cs = (pick.match(/charset="?([\w-]+)"?/i) || [])[1];
      let decoded = decodeBody(pm ? pm[1] : pick, enc, cs);
      if (!plain && html) decoded = stripHtml(decoded);
      text = decoded;
    }
  } else {
    const enc = headers["content-transfer-encoding"];
    const cs = (headRaw.match(/charset="?([\w-]+)"?/i) || [])[1];
    let decoded = decodeBody(bodyRaw, enc, cs);
    if (/text\/html/i.test(headers["content-type"] || "")) decoded = stripHtml(decoded);
    text = decoded;
  }
  return { from, fromEmail, to: fixMojibake(decodeRFC2047(headers["to"] || "")), subject, messageId, date, text: fixMojibake(text).trim() };
}

/* 头部/正文若被按 latin1 误读（裸 UTF-8 无 RFC2047），尝试还原；已含 CJK 的正常文本不动 */
function fixMojibake(s) {
  const str = String(s || "");
  if (!/[\u00c0-\u00f4][\u0080-\u00bf]/.test(str) || /[\u4e00-\u9fff]/.test(str)) return str;
  try {
    const dec = new TextDecoder("utf-8").decode(Buffer.from(str, "latin1"));
    if (!/\ufffd/.test(dec)) return dec;
  } catch {}
  return str;
}

module.exports = { parseEml, stripHtml, decodeRFC2047 };
