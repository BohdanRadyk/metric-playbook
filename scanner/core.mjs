// Core logic shared by the daily scanner. Uses only global fetch (Node 20+).

export const METRIC_API = "https://api.metric.xyz/public/v1/";
export const HL_API = "https://api.hyperliquid.xyz/info";
export const CHAINS = {
  ethereum: { id: 1, rpc: "https://rpc.metric.xyz/1", blockTime: 12, label: "Ethereum" },
  BSC: { id: 56, rpc: "https://rpc.metric.xyz/56", blockTime: 0.45, label: "BNB Chain" },
  Robinhood: { id: 4663, rpc: "https://rpc.metric.xyz/4663", blockTime: 0.1, label: "Robinhood" },
};
export const CHAIN_BY_ID = Object.fromEntries(Object.entries(CHAINS).map(([k, v]) => [v.id, { key: k, ...v }]));
export const TOPIC_ADD = "0xa55772434bee2a347743b1e8086fa44bac69a060e124ec92ab6b9cc7fc5268af";

const STABLES = new Set(["USDC", "USDT", "USDG", "USDE", "SUSDE", "DAI", "USD1", "FDUSD"]);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- Metric API with rate-limit handling ----------
let lastCall = 0;
export async function metric(path, { minGapMs = 120, maxWaitRetries = 12 } = {}) {
  for (let attempt = 0; attempt <= maxWaitRetries; attempt++) {
    const gap = Date.now() - lastCall;
    if (gap < minGapMs) await sleep(minGapMs - gap);
    lastCall = Date.now();
    let res, text;
    try {
      res = await fetch(METRIC_API + path, { headers: { accept: "application/json" } });
      text = await res.text();
    } catch (e) {
      log("network error", path, e.message);
      await sleep(5000);
      continue;
    }
    if (res.ok) return JSON.parse(text);
    if (res.status === 404) return null;
    const limited = res.status === 429 || /too many/i.test(text);
    if (limited) {
      const ra = Number(res.headers.get("retry-after"));
      const waitS = Number.isFinite(ra) && ra > 0 ? ra + 5 : 120;
      log(`rate limited (${res.status}), waiting ${waitS}s`);
      await sleep(waitS * 1000);
      continue;
    }
    log("metric error", res.status, path, text.slice(0, 160));
    await sleep(3000);
  }
  throw new Error("metric: gave up on " + path);
}

export async function hl(body) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(HL_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (r.ok) return await r.json();
      await sleep(2000 * (i + 1));
    } catch {
      await sleep(2000 * (i + 1));
    }
  }
  return null;
}

async function rpc(url, method, params) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      return j.result;
    } catch (e) {
      if (i === 5) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}

// ---------- Pools ----------
export async function loadPools() {
  const out = [];
  let offset = 0;
  for (;;) {
    const j = await metric(`evm/metadata?include24h=true&fiat=USD&offset=${offset}&count=100`);
    if (!j?.data?.length) break;
    out.push(...j.data);
    if (j.nextOffset == null || j.nextOffset >= j.total) break;
    offset = j.nextOffset;
  }
  return out
    .filter((p) => CHAINS[p.chain])
    .map((p) => ({
      address: p.poolAddress.toLowerCase(),
      chain: p.chain,
      chainId: CHAINS[p.chain].id,
      pair: `${p.token0Symbol}/${p.token1Symbol}`,
      token0: { symbol: p.token0Symbol, decimals: p.token0Decimals, price: p.token0FiatPrice },
      token1: { symbol: p.token1Symbol, decimals: p.token1Decimals, price: p.token1FiatPrice },
      tvl: p.tvlFiat || 0,
      curator: p.adminUsername || null,
      tier: p.classificationSummary?.tierQualification || p.tier || null,
      volume7d: p.volumeByWindow?.["7d"] ?? null,
      markoutApr7d: p.markoutByWindow?.["7d"]?.byHorizon?.["5m"]?.aprBps != null ? p.markoutByWindow["7d"].byHorizon["5m"].aprBps / 100 : null,
      apr7d: p.aprBps7d != null ? p.aprBps7d / 100 : null,
    }));
}

// ---------- Wallet discovery from add-liquidity logs ----------
export async function discover(pools, state, { lookbackDays = 30, chunk = 5000 } = {}) {
  for (const [key, c] of Object.entries(CHAINS)) {
    const addrs = pools.filter((p) => p.chain === key).map((p) => p.address);
    if (!addrs.length) continue;
    const latest = parseInt(await rpc(c.rpc, "eth_blockNumber", []), 16);
    const st = (state.chains[c.id] ||= {});
    const fromDefault = latest - Math.ceil((lookbackDays * 86400) / c.blockTime);
    let from = st.lastBlock ? st.lastBlock + 1 : Math.max(0, fromDefault);
    if (!st.poolsV1) from = Math.max(0, fromDefault); // one-time re-read so every wallet also remembers its pools
    if (from < fromDefault) from = fromDefault; // never go further back than the lookback
    let found = 0;
    log(`discover ${key}: blocks ${from}..${latest}`);
    const groups = [];
    for (let i = 0; i < addrs.length; i += 40) groups.push(addrs.slice(i, i + 40));
    const jobs = [];
    for (let b = from; b <= latest; b += chunk) for (const g of groups) jobs.push([b, Math.min(latest, b + chunk - 1), g]);
    const CONC = 4;
    for (let i = 0; i < jobs.length; i += CONC) {
      const batch = await Promise.all(jobs.slice(i, i + CONC).map(async ([b, to, g]) => {
        try {
          return await rpc(c.rpc, "eth_getLogs", [{ address: g, topics: [TOPIC_ADD], fromBlock: "0x" + b.toString(16), toBlock: "0x" + to.toString(16) }]);
        } catch (e) {
          log(`getLogs failed ${key} ${b}-${to}: ${e.message}`);
          return [];
        }
      }));
      for (const logs of batch) for (const l of logs || []) {
        const owner = ("0x" + l.topics[1].slice(26)).toLowerCase();
        const w = (state.wallets[owner] ||= { chains: [], firstSeen: Date.now(), lastScanned: 0 });
        if (!w.chains.includes(c.id)) w.chains.push(c.id);
        const pk = c.id + ':' + String(l.address).toLowerCase();
        w.pools ||= []; if (!w.pools.includes(pk)) w.pools.push(pk);
        const ts = Date.now() - (latest - parseInt(l.blockNumber, 16)) * c.blockTime * 1000;
        w.lastActivity = Math.max(w.lastActivity || 0, Math.round(ts));
        found++;
      }
      if (i % 400 === 0 && i) log(`discover ${key}: ${i}/${jobs.length} requests`);
    }
    st.lastBlock = latest; st.poolsV1 = true;
    log(`discover ${key}: ${found} add events`);
  }
}

// ---------- Scan one wallet ----------
const toNum = (raw, dec) => Number(BigInt(raw || "0")) / 10 ** dec;

export async function scanWallet(addr, chainIds, poolIndex) {
  const result = { address: addr, scannedAt: Date.now(), pools: [], value: 0, net7d: 0, net30d: 0, markout30d: 0 };
  for (const chainId of chainIds) {
    const positions = await metric(`evm/${chainId}/positions/${addr}`);
    if (!Array.isArray(positions)) continue;
    const byPool = {};
    for (const p of positions) {
      const pool = poolIndex[p.poolAddress.toLowerCase()];
      const dec0 = pool?.token0.decimals ?? 18, dec1 = pool?.token1.decimals ?? 18;
      const a0 = toNum(p.token0Amount, dec0), a1 = toNum(p.token1Amount, dec1);
      const v = a0 * (p.token0FiatPrice || 0) + a1 * (p.token1FiatPrice || 0);
      const k = p.poolAddress.toLowerCase();
      const e = (byPool[k] ||= { amount0: 0, amount1: 0, value0: 0, value1: 0, value: 0, ranges: [], lastDeposit: 0 });
      e.amount0 += a0; e.amount1 += a1; e.value += v;
      e.value0 += a0 * (p.token0FiatPrice || 0); e.value1 += a1 * (p.token1FiatPrice || 0);
      if (v > 1 && p.range) e.ranges.push([p.range.lowerOffsetRatio, p.range.upperOffsetRatio]);
      e.lastDeposit = Math.max(e.lastDeposit, (p.lastDepositTimestamp || 0) * 1000);
    }
    for (const [poolAddr, e] of Object.entries(byPool)) {
      if (e.value < 1) {
        // closed pool: still count its 30d profit if it was active in the window
        if (e.lastDeposit && Date.now() - e.lastDeposit < 30 * 86400000) {
          const pf = await metric(`evm/${chainId}/${poolAddr}/positions/${addr}/performance?contract_version=v1&period=30d&fiat=USD`);
          for (const pos of pf?.positions || []) { result.net30d += pos.summary?.netFiat || 0; result.closedNet30d = (result.closedNet30d || 0) + (pos.summary?.netFiat || 0); result.capSec30dClosed = (result.capSec30dClosed || 0) + (pos.markoutByHorizon?.["5m"]?.capitalSecondsFiat || 0); }
        }
        continue;
      }
      const pool = poolIndex[poolAddr];
      const perf = {};
      for (const period of ["7d", "30d"]) {
        const pf = await metric(`evm/${chainId}/${poolAddr}/positions/${addr}/performance?contract_version=v1&period=${period}&fiat=USD`);
        let net = 0, mk = 0, inRange = 0, open = 0, cs = 0;
        for (const pos of pf?.positions || []) {
          net += pos.summary?.netFiat || 0;
          mk += pos.markoutByHorizon?.["5m"]?.markoutFiat || 0;
          cs += pos.markoutByHorizon?.["5m"]?.capitalSecondsFiat || 0;
          if (pos.isOpen) { open++; if (pos.rangeStatus === "in_range") inRange++; }
        }
        perf[period] = { net, mk, inRange, open, cs };
      }
      const widths = e.ranges.map(([lo, up]) => (up - lo) * 100);
      result.pools.push({
        pool: poolAddr,
        chainId,
        pair: pool?.pair || "?",
        token0: pool?.token0.symbol, token1: pool?.token1.symbol,
        amount0: e.amount0, amount1: e.amount1,
        value0: e.value0, value1: e.value1,
        value: e.value,
        ranges: e.ranges,
        avgWidthPct: widths.length ? widths.reduce((a, b) => a + b, 0) / widths.length : null,
        inRange: perf["7d"].inRange, open: perf["7d"].open,
        net7d: perf["7d"].net, net30d: perf["30d"].net, markout30d: perf["30d"].mk, capSec30d: perf["30d"].cs,
        lastDeposit: e.lastDeposit,
      });
      result.value += e.value; result.net7d += perf["7d"].net; result.net30d += perf["30d"].net; result.markout30d += perf["30d"].mk; result.capSec30d = (result.capSec30d || 0) + perf["30d"].cs;
    }
  }
  result.pools.sort((a, b) => b.value - a.value);
  return result;
}

// ---------- Hyperliquid hedge detection ----------
const ALIASES = { ANT: ["ANTH", "ANT", "ANTHROPIC"], ANTX: ["ANTH", "ANT"], SPCX: ["SPACEX", "SPCX"], SKHY: ["SKHX", "SKHYNIX"], PRL: ["PRL"], XAUT: ["GOLD", "PAXG", "XAUT"], PAXG: ["PAXG", "GOLD"] };
export function hlNames(symbol, chainId) {
  let s = (symbol || "").toUpperCase();
  if (STABLES.has(s)) return [];
  if (["WETH", "WSTETH", "STETH"].includes(s)) return ["ETH"];
  if (["WBTC", "CBBTC", "BTCB", "TBTC"].includes(s)) return ["BTC"];
  if (s === "WBNB") return ["BNB"];
  if (s.startsWith("W") && s.length > 3 && !["WLD", "WIF"].includes(s)) s = s.replace(/^W/, "");
  if (chainId === 56 && s.length >= 3 && s.endsWith("B") && !["BNCB", "CAKE"].includes(s)) s = s.slice(0, -1);
  return ALIASES[s] || [s];
}

const LIGHTER = [["https://mainnet.zklighter.elliot.ai", "lighter"], ["https://api.rh.lighter.xyz", "lighter-rh"]];
export async function lighterShorts(addr) {
  const out = [];
  for (const [host, venue] of LIGHTER) {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(`${host}/api/v1/account?by=l1_address&value=${addr}`);
        if (r.status === 429) { await sleep(3000 * (i + 1)); continue; }
        if (!r.ok) break; // no account on this venue
        const j = await r.json();
        for (const acc of j.accounts || []) for (const p of acc.positions || []) {
          const size = Number(p.position);
          if (Number(p.sign) === -1 && size > 0) out.push({ name: String(p.symbol).toUpperCase(), size, venue });
        }
        break;
      } catch { await sleep(2000 * (i + 1)); }
    }
  }
  return out;
}

let dexCache = null;
export async function hedgeCheck(addr, walletResult) {
  if (!dexCache) {
    const d = await hl({ type: "perpDexs" });
    dexCache = [""].concat((d || []).filter(Boolean).map((x) => x.name));
  }
  const shorts = {}; // NAME -> {size, venues}
  for (const dex of dexCache) {
    const st = await hl(dex ? { type: "clearinghouseState", user: addr, dex } : { type: "clearinghouseState", user: addr });
    for (const ap of st?.assetPositions || []) {
      const p = ap.position;
      const szi = Number(p.szi);
      if (szi >= 0) continue;
      const name = (p.coin.includes(":") ? p.coin.split(":")[1] : p.coin).toUpperCase();
      const e = (shorts[name] ||= { size: 0, venues: [] });
      e.size += -szi;
      e.venues.push(dex || "hyperliquid");
    }
  }
  for (const x of await lighterShorts(addr)) {
    const e = (shorts[x.name] ||= { size: 0, venues: [] });
    e.size += x.size;
    e.venues.push(x.venue);
  }
  // volatile tokens held in pools (amount + USD value)
  const tokens = {};
  for (const pl of walletResult.pools) {
    for (const [sym, amt, val] of [[pl.token0, pl.amount0, pl.value0], [pl.token1, pl.amount1, pl.value1]]) {
      const names = hlNames(sym, pl.chainId);
      if (!names.length || !amt) continue;
      const t = (tokens[names[0]] ||= { names, amount: 0, value: 0 });
      t.amount += amt;
      t.value += val || 0;
    }
  }
  let volatileValue = 0, hedgedValue = 0;
  const outTokens = {};
  for (const [key, t] of Object.entries(tokens)) {
    const m = t.names.map((n) => shorts[n]).find(Boolean);
    const short = m ? m.size : 0;
    const ratio = t.amount ? short / t.amount : 0;
    volatileValue += t.value;
    hedgedValue += Math.min(ratio, 1) * t.value;
    outTokens[key] = { amount: +t.amount.toPrecision(6), value: Math.round(t.value), short: +short.toPrecision(6), ratio: +ratio.toFixed(3), venues: m ? [...new Set(m.venues)] : [] };
  }
  return {
    checkedAt: Date.now(),
    tokens: outTokens,
    volatileValue: Math.round(volatileValue),
    hedgedValue: Math.round(hedgedValue),
    hedgeShare: volatileValue ? +(hedgedValue / volatileValue).toFixed(3) : null,
  };
}
