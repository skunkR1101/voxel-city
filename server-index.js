import { DurableObject } from "cloudflare:workers";

const SLOTS = 8; // 席の数（ゲームと同じ8人まで）
const AUTH_KEY = "__auth"; // 部屋の入場の印（保存はするが、ほかの人には送らない）

// 新しい方かどうか（時刻が同じときは、送った人の名前で決める。端末どうしで同じ結果になる）
function isNewer(e, cur) {
  if (!cur) return true;
  if (e.ts !== cur.ts) return e.ts > cur.ts;
  return String(e.peer) > String(cur.peer);
}
function validEntry(p) {
  return Array.isArray(p) && typeof p[0] === "string" && p[0].length > 0 && p[0].length <= 1000
    && !p[0].startsWith("__")
    && p[1] && typeof p[1] === "object" && typeof p[1].ts === "number";
}

// 部屋ごとに1つ作られる中継。席（0〜7）を管理し、宛先の人だけにメッセージを届ける
export class RoomDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const slot = Number(url.searchParams.get("slot"));
    if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) {
      return new Response("bad slot", { status: 400 });
    }
    // 入場の印：最初に入った人の印を部屋の印として覚え、以後はそれと一致する人だけ入れる
    const auth = url.searchParams.get("auth") || "";
    if (!/^[0-9a-f]{32,128}$/.test(auth)) return new Response("bad auth", { status: 400 });
    const ok = await this.ctx.blockConcurrencyWhile(async () => {
      const saved = await this.ctx.storage.get(AUTH_KEY);
      if (saved === undefined) { await this.ctx.storage.put(AUTH_KEY, auth); return true; }
      return saved === auth;
    });
    if (!ok) return new Response("forbidden", { status: 403 });

    const [client, server] = Object.values(new WebSocketPair());
    const taken = this.ctx.getWebSockets().some(ws => ws.deserializeAttachment()?.slot === slot);
    this.ctx.acceptWebSocket(server);
    if (taken) {
      // 席が使用中：4409 で閉じる（接続した側は「使用中」と分かる）
      server.close(4409, "taken");
      return new Response(null, { status: 101, webSocket: client });
    }
    server.serializeAttachment({ slot });
    server.send(JSON.stringify({ t: "welcome", slot }));
    this.broadcastRoster(null);
    return new Response(null, { status: 101, webSocket: client });
  }

  // 送り主の席は、サーバーが付ける（相手が偽れないように）
  async webSocketMessage(ws, message) {
    const me = ws.deserializeAttachment();
    if (!me) return;
    let m;
    try { m = JSON.parse(message); } catch (e) { return; }
    if (!m) return;
    // 生きているかの確認（クライアントの ping に pong を返す）
    if (m.ping) { try { ws.send(JSON.stringify({ t: "pong" })); } catch (e) {} return; }
    // 部屋の内容の保存（段階A）
    if (m.store === "put") { await this.storePut(m.entries); return; }
    if (m.store === "get") { await this.storeGet(ws); return; }
    if (!Number.isInteger(m.to)) return;
    for (const other of this.ctx.getWebSockets()) {
      const a = other.deserializeAttachment();
      if (a && a.slot === m.to) {
        other.send(JSON.stringify({ t: "msg", from: me.slot, data: m.data }));
        return;
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    const me = ws.deserializeAttachment();
    try { ws.close(code, reason); } catch (e) {}
    if (me) this.broadcastRoster(ws);
  }

  async webSocketError(ws) {
    const me = ws.deserializeAttachment();
    try { ws.close(1011, "error"); } catch (e) {}
    if (me) this.broadcastRoster(ws);
  }

  // 部屋の内容を保存する。同じ項目は、新しい方だけ残す
  async storePut(entries) {
    if (!Array.isArray(entries)) return;
    const list = entries.filter(validEntry);
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100);
      const keys = part.map(p => p[0]);
      const cur = await this.ctx.storage.get(keys);
      const obj = {};
      for (const [k, e] of part) {
        if (isNewer(e, cur.get(k))) obj[k] = e;
      }
      if (Object.keys(obj).length) await this.ctx.storage.put(obj);
    }
  }

  // 保存してある内容を、全部送る（分けて送る）
  async storeGet(ws) {
    const items = [];
    let start = undefined;
    for (;;) {
      const page = await this.ctx.storage.list(start === undefined ? { limit: 1000 } : { start, limit: 1000 });
      if (page.size === 0) break;
      for (const [k, v] of page) {
        if (!k.startsWith("__")) items.push([k, v]);
      }
      const last = [...page.keys()].pop();
      if (page.size < 1000) break;
      start = last + "\u0000";
    }
    let part = [], size = 0;
    for (const [k, e] of items) {
      part.push([k, e]);
      size += k.length + 200;
      if (size > 512 * 1024) {
        ws.send(JSON.stringify({ t: "snapshot", entries: part, end: false }));
        part = []; size = 0;
      }
    }
    ws.send(JSON.stringify({ t: "snapshot", entries: part, end: true }));
  }

  // 今いる席の一覧を、全員に知らせる（抜けた人は除く）
  broadcastRoster(leaving) {
    const slots = [];
    const sockets = this.ctx.getWebSockets().filter(ws => ws !== leaving);
    for (const ws of sockets) {
      const a = ws.deserializeAttachment();
      if (a) slots.push(a.slot);
    }
    const msg = JSON.stringify({ t: "roster", slots });
    for (const ws of sockets) {
      try { ws.send(msg); } catch (e) {}
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("voxel room server OK");
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 400 });
    }
    const room = url.searchParams.get("room") || "";
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(room)) return new Response("bad room", { status: 400 });
    return env.ROOM.getByName(room).fetch(request);
  },
};
