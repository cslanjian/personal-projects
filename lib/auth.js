"use strict";
/* 登录鉴权（与 home 分支同款：REQUIRE_LOGIN 首启锁定、scrypt 校验、HttpOnly 会话） */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const sessions = new Map(); // token -> username
let AUTH = null;

function genStrongPassword() {
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digit = "23456789";
  const special = "!@#$%^&*+-_=?";
  const all = lower + upper + digit + special;
  const pick = (s) => s[crypto.randomInt(s.length)];
  const chars = [pick(lower), pick(upper), pick(digit), pick(special)];
  while (chars.length < 16) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function init(root) {
  const dir = path.join(root, "data");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "auth.json");
  if (fs.existsSync(file)) {
    AUTH = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof AUTH.loginRequired !== "boolean") AUTH.loginRequired = false;
    return;
  }
  const envOn = ["1", "true", "yes", "on"].includes(String(process.env.REQUIRE_LOGIN || "").toLowerCase());
  const initialPassword = genStrongPassword();
  const salt = crypto.randomBytes(16).toString("hex");
  AUTH = {
    loginRequired: envOn,
    username: "lanjian",
    passwordHash: salt + ":" + crypto.scryptSync(initialPassword, salt, 64).toString("hex"),
    initialPassword,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(AUTH, null, 2), "utf8");
  if (envOn) {
    console.log("[auth] 首启已创建登录配置（锁定）。初始账号 lanjian，初始密码:", initialPassword);
  } else {
    console.log("[auth] 未设置 REQUIRE_LOGIN，是否登录=false（锁定）");
  }
}

function verify(pw) {
  const stored = AUTH.passwordHash || "";
  const i = stored.indexOf(":");
  if (i < 0) return false;
  const salt = stored.slice(0, i);
  const hash = stored.slice(i + 1);
  const h = Buffer.from(crypto.scryptSync(String(pw), salt, 64).toString("hex"));
  const e = Buffer.from(hash, "hex");
  return h.length === e.length && crypto.timingSafeEqual(h, e);
}

function getToken(req) {
  const m = /(?:^|;\s*)pps_token=([A-Za-z0-9]+)/.exec(req.headers.cookie || "");
  return m ? m[1] : null;
}
function isAuthed(req) {
  const t = getToken(req);
  return !!(t && sessions.get(t) === AUTH.username);
}
function login(username, password) {
  if (username !== AUTH.username || !verify(password)) return null;
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, AUTH.username);
  return token;
}
function logout(req) {
  sessions.delete(getToken(req));
}
function get() {
  return AUTH;
}
module.exports = { init, get, isAuthed, login, logout };
