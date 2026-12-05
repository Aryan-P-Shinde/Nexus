// Turns the raw per-room event log into what the UI shows. Pure functions, easy to reason about:
// events are applied in seq order, so late-arriving older pages (history) re-derive correctly.

export function deriveMessages(events, decrypted, roomId, kind) {
  const list = [...events.values()].sort((a, b) => a.seq - b.seq);
  const out = [];
  const bySeq = new Map();
  const seenCid = new Set();

  const body = (ev) => {
    if (ev.p.deleted) return { deleted: true };
    if (kind === "dm") {
      const d = decrypted.get(`${roomId}:${ev.seq}`);
      if (!d) return { pending: true };
      if (d.error) return { error: d.error };
      return { text: d.value.text, att: d.value.att };
    }
    return { text: ev.p.text, att: ev.p.att };
  };

  for (const ev of list) {
    if (ev.type === "msg") {
      const key = `${ev.from.id}|${ev.cid}`;
      if (ev.cid && seenCid.has(key)) continue; // a replayed envelope is shown once
      if (ev.cid) seenCid.add(key);
      const m = { seq: ev.seq, cid: ev.cid, from: ev.from, ts: ev.ts, edited: false, reactions: new Map(), ...body(ev) };
      out.push(m);
      bySeq.set(ev.seq, m);
      continue;
    }
    const m = bySeq.get(ev.target);
    if (!m) continue; // target not loaded (older than the window)
    if (ev.type === "edit" && ev.from.id === m.from.id && !m.deleted) {
      const b = body(ev);
      if (!b.pending || !m.text) Object.assign(m, b, { edited: true });
    } else if (ev.type === "del" && ev.from.id === m.from.id) {
      m.deleted = true;
    } else if (ev.type === "react") {
      const set = m.reactions.get(ev.p.emoji) ?? new Set();
      ev.p.on ? set.add(ev.from.id) : set.delete(ev.from.id);
      set.size ? m.reactions.set(ev.p.emoji, set) : m.reactions.delete(ev.p.emoji);
    }
  }
  return out;
}

// Tiny deterministic hash -> stable colour slot for each author.
export function authorSlot(name, slots = 6) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h % slots;
}

export const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
export const fmtDay = (iso) => new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
export const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
