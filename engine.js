/* Baobab engine: reads a Capitec statement and works out the numbers, all on this device.
   Mirrors backend/app/{parser,categories,insights,plan}.py so the app gives the same answers
   with or without the server. Works in the browser (window.Baobab) and in Node (module.exports). */
(function (root) {
  'use strict';

  /* ---------------- PDF → text (pdf.js) ---------------- */
  async function pdfToText(pdfjs, buf, cw = 4.4) {
    const doc = await pdfjs.getDocument({data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false}).promise;
    const out = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const tc = await (await doc.getPage(n)).getTextContent();
      const items = tc.items.filter((i) => i.str && i.str.trim()).map((i) => ({x: i.transform[4], y: i.transform[5], s: i.str, w: i.width}));
      items.sort((a, b) => b.y - a.y || a.x - b.x);
      const lines = [];
      for (const it of items) { const l = lines.find((l) => Math.abs(l.y - it.y) < 2.5); l ? l.items.push(it) : lines.push({y: it.y, items: [it]}); }
      lines.sort((a, b) => b.y - a.y);
      for (const l of lines) {
        l.items.sort((a, b) => a.x - b.x);
        let s = '', end = 0;
        for (const it of l.items) {
          const col = Math.round(it.x / cw);
          if (s.length && col <= s.length) s += it.x - end > 6 ? '  ' : ' ';
          else s = s.padEnd(col, ' ');
          s += it.s; end = it.x + it.w;
        }
        out.push(s);
      }
    }
    return out.join('\n');
  }

  /* ---------------- parser ---------------- */
  const AMOUNT = '-?\\d{1,3}(?: \\d{3})*\\.\\d{2}';
  const ROW = /^\s*(\d{2})\/(\d{2})\/(\d{4})\s+(.*)$/;
  const FOOTER = /Capitec Bank|Client Care|Unique Document|Includes VAT|Page \d+ of/i;
  const CAPITEC_CATEGORIES = ('Fees|Groceries|Restaurants|Online Store|Fuel|Subscriptions|Clothing & Shoes|Software/Games|Transfer|' +
    'Digital Payments|Other Income|Donations|Takeaways|Alcohol|Uncategorised|Sport & Hobbies|Medical Aid|Pharmacy|' +
    'Digital Subscriptions|Movies|Interest|Personal Care|Payment Received|Account Payment Received|Other Transport|' +
    'Other Personal & Family|Public Transport|Children & Dependants|Holiday|Betting/Lottery|Allowance|Activities|Gifts|' +
    'Home Improvements|Furniture & Appliances|Going Out|Home Maintenance|Vehicle Maintenance|Entertainment|Electricity|' +
    'Cellphone|Garden|Insurance|Doctors & Therapists|Education|Rent|Bond|Salary|Refunds|Cash Withdrawal|Parking|Toll|' +
    'Vehicle Finance|Loans|Investments|Savings').split('|').sort((a, b) => b.length - a.length);
  const KNOWN = new Set(CAPITEC_CATEGORIES);
  const num = (s) => parseFloat(s.replace(/[ R]/g, ''));
  const money = (s) => { if (s == null) return null; const neg = s.includes('-'); const v = num(s.replace(/-/g, '')); return neg ? -v : v; };
  const header = (t, label) => { const m = t.match(new RegExp(label + ':\\s*(R?-?R?[\\d ]+\\.\\d{2}|\\d{2}/\\d{2}/\\d{4})')); return m ? m[1] : null; };
  const toISO = (s) => s ? `${s.slice(6, 10)}-${s.slice(3, 5)}-${s.slice(0, 2)}` : null;

  function splitText(body) {
    const parts = body.trim().split(/\s{2,}/).filter(Boolean);
    let desc = parts[0] || '', cat = parts.slice(1).join(' ');
    if (!cat) for (const c of CAPITEC_CATEGORIES) if (desc.endsWith(' ' + c)) return [desc.slice(0, -c.length - 1).trim(), c];
    return [desc, cat];
  }

  function parseText(text) {
    if (!text.includes('Transaction History') || !/capitec|Main Account Statement/i.test(text)) throw Object.assign(new Error("This isn't a Capitec account statement."), {notStatement: true});
    if (/Savings (Plan|Pocket)/i.test(text.slice(0, 600)) && !/Main Account/i.test(text.slice(0, 600)))
      throw Object.assign(new Error('This is a savings pocket statement. Baobab needs your main account statement.'), {pocketText: text});
    const opening = money(header(text, 'Opening Balance'));
    if (opening == null) throw new Error("Couldn't find the opening balance on page 1.");
    const closing = money(header(text, 'Closing Balance'));
    const lines = text.split('\n');
    const start = lines.findIndex((l) => l.trim().startsWith('Transaction History'));
    // Card purchases still pending sit after the history. They aren't in the balance yet, so keep them apart.
    let stop = lines.findIndex((l, i) => i > start && /^Pending (Card )?Transactions/i.test(l.trim()));
    if (stop < 0) stop = lines.length;
    const pending = [];
    for (const line of lines.slice(stop + 1)) {
      const m = line.match(/^\s*(\d{2})\/(\d{2})\/(\d{4})\s+(.*?)\s{2,}.*?(-?)R\s?([\d ]+\.\d{2})\s*$/);
      if (m) pending.push({date: `${m[3]}-${m[2]}-${m[1]}`, description: m[4].trim(), amount: (m[5] ? -1 : 1) * num(m[6])});
    }
    const rows = [];
    const amtRe = new RegExp('(?<![\\d.])(' + AMOUNT + ')(?=\\s|$)', 'g');
    for (const line of lines.slice(start + 1, stop)) {
      const m = line.match(ROW);
      if (m) {
        const [, dd, mm, yyyy, rest] = m;
        const amounts = [...rest.matchAll(amtRe)];
        if (!amounts.length) continue;
        const bal = amounts[amounts.length - 1];
        const body = rest.slice(0, amounts.length > 1 ? amounts[0].index : bal.index);
        const [desc, cat] = splitText(body);
        rows.push({date: `${yyyy}-${mm}-${dd}`, desc, cat, nums: amounts.slice(0, -1).map((a) => num(a[1])), bal: num(bal[1])});
      } else if (rows.length && line.trim() && line.startsWith(' ') && !FOOTER.test(line)) {
        if (/^(Date |Description)/.test(line.trim())) continue;
        const indent = line.length - line.trimStart().length;
        const r = rows[rows.length - 1];
        if (indent > 40) r.cat = (r.cat + ' ' + line.trim()).trim();
        else { const [d, c] = splitText(line); r.desc += ' ' + d; if (c) r.cat = (r.cat + ' ' + c).trim(); }
      }
    }
    for (const r of rows) {
      const w = r.desc.split(/\s+/);
      for (const k of [1, 2]) { const head = w.slice(-k).join(' '); if (r.cat && KNOWN.has(`${head} ${r.cat}`)) { r.cat = `${head} ${r.cat}`; r.desc = w.slice(0, -k).join(' '); break; } }
    }
    let prev = opening;
    const txns = rows.map((r) => {
      const change = +(r.bal - prev).toFixed(2); let amount, fee;
      if (r.nums.length >= 2 && Math.abs(r.nums[0] + r.nums[1] - change) < 0.011) [amount, fee] = r.nums;
      else if (r.nums.length === 1 && Math.abs(r.nums[0] - change) < 0.011) [amount, fee] = [r.nums[0], 0];
      else [amount, fee] = [change, 0];
      prev = r.bal;
      return {date: r.date, description: r.desc.split(/\s+/).join(' '), bankCategory: r.cat.split(/\s+/).join(' '), amount, fee, balance: r.bal};
    });
    const last = txns[txns.length - 1];
    if (closing != null && last && Math.abs(last.balance - closing) > 0.011)
      throw new Error(`Balances don't add up: last row R${last.balance.toFixed(2)}, statement says R${closing.toFixed(2)}.`);
    return {opening, closing, from: toISO(header(text, 'From Date')), to: toISO(header(text, 'To Date')), txns, pending};
  }

  /* ---------------- categories ---------------- */
  const GROUPS = {'Salary': 'income', 'Other income': 'income', 'Pocket transfer': 'internal', 'Medical aid': 'bills', 'Gym': 'bills',
    'Subscriptions': 'bills', 'Memberships & donations': 'bills', 'Internet & phone': 'bills', 'Bank fees': 'bills',
    'Groceries': 'everyday', 'Fuel & transport': 'everyday', 'Health & care': 'everyday', 'Home': 'everyday',
    'Eating out': 'wants', 'Games & fun': 'wants', 'Betting': 'wants', 'Clothing': 'wants', 'Online shopping': 'wants',
    'Gifts & people': 'wants', 'Cash withdrawal': 'wants', 'Other': 'wants'};
  const CATEGORIES = Object.keys(GROUPS);
  const BRANDS = {'steam': 'Steam', 'playstation': 'PlayStation', 'psn': 'PlayStation', 'ster kinekor': 'Ster-Kinekor',
    'chess.com': 'Chess.com', 'hollywoodbets': 'Hollywoodbets', 'yesplay': 'YesPlay', 'oculus': 'Oculus',
    'apple.com': 'Apple (Claude, iCloud+, apps)', 'uber eats': 'Uber Eats', 'netflix': 'Netflix', 'spotify': 'Spotify',
    'takealot': 'Takealot', 'sixty60': 'Checkers Sixty60', 'disc prem': 'Discovery medical aid', 'ceyboxx': 'Ceyboxx CrossFit', 'wispr': 'Wispr',
    'microsoft': 'Microsoft', 'afriforum': 'AfriForum', 'amazon prime': 'Amazon Prime', 'lego': 'Lego', 'wow (': 'Wow internet'};
  const PREFIXES = /^(recurring card purchase|online purchase|eft debit order|debit order|banking app( external)?( payshap)?( immediate)?( payment| transfer)?( to)?|payshap payment( received)?|card purchase|pos purchase|international online purchase|apple pay purchase|(?:[a-z]+ ){0,3}purchase (?:refund|reversal))\s*(\(\d+\))?\s*:?\s*/i;
  const NOISE = /\(card \d+\)|\([^)]*\d{4,}[^)]*\)|\bdigital\b$|\b(?=\w*\d)\w{6,}\b|\d{6,}|\brtc\b|[_*#]+/gi;

  function merchantOf(description) {
    const low = description.toLowerCase().replace(/sterkinekor/g, 'ster kinekor');
    if (!low.includes('fee')) {
      if (low.includes('recurring') && low.includes('uber') && !low.includes('eats')) return 'uber one';
      for (const k of Object.keys(BRANDS)) if (low.includes(k)) return k.replace(/[ (]+$/, '');
    }
    let d = description.trim().replace(PREFIXES, '').replace(NOISE, ' ').toLowerCase().replace(/[^a-z0-9&.' ]+/g, ' ');
    return d.split(/\s+/).filter(Boolean).slice(0, 3).join(' ') || low.slice(0, 30);
  }
  const JUNK = new Set('cape town somerset wes west london dublin amsterdam stockholm cork seattle san francisco milnerton parktown durban johannesburg sandton stellenbosch paarl strand gb mall ss w za wc western gauteng'.split(' '));
  const VIA = new Set('yoco payfast dl zapper snapscan sq ikhokha pp ap ik wl'.split(' ')), NICE = {sterkinekor: 'Ster-Kinekor', dischem: 'Dis-Chem', mcdonalds: "McDonald's", spur: 'Spur', woolies: 'Woolworths', bk: 'Burger King'};
  // Names you gave a shop yourself win over the cleaned-up bank text.
  let NAMES = {};
  function setNames(map) { NAMES = map && typeof map === 'object' ? map : {}; }
  const CUT = {coff: 'coffee', cof: 'coffee', restau: 'restaurant', restaur: 'restaurant', rest: 'restaurant', supermar: 'supermarket', supermkt: 'supermarket', phar: 'pharmacy', pharm: 'pharmacy', pharma: 'pharmacy',
    hypermar: 'hypermarket', bakry: 'bakery', btlstr: 'bottle store', liq: 'liquor', grill: 'grill', kitc: 'kitchen', kitch: 'kitchen', boo: 'books', bks: 'books', intl: 'international', svc: 'service', stn: 'station', statio: 'station', stati: 'station'};
  // Card machines also cut the town short ("Somerse", "Stellenb") or glue it together ("Capetown").
  const PLACE = /^(somer$|somers[e-t]|fsa$|stellen|johannes|capeto|pretori|centuri|vergeleg|gordonsb|kleinmo|paardevl|hermanu|bellvil|durbanv|parelbe|randbur|midrand|centena)/;
  const labelOf = (m) => NAMES[m] || plainLabel(m);
  function plainLabel(m) {
    const mv = /^transfer (from|to) (.+)$/i.exec(m || ''); if (mv) return (mv[1].toLowerCase() === 'from' ? 'From ' : 'To ') + mv[2].toLowerCase().replace(/^./, (c) => c.toUpperCase());
    if (m === 'uber one') return 'Uber One';
    for (const [k, v] of Object.entries(BRANDS)) if (k.replace(/[ (]+$/, '') === m) return v;
    let w = m.split(' ');
    while (w.length > 1 && VIA.has(w[0])) w = w.slice(1);  // Yoco, PayFast: the till, not the shop
    const keep = w.filter((x, i) => !JUNK.has(x) && !/\d/.test(x) && !(i && PLACE.test(x)));
    // Card machines cut names short: put the common words back together. BP, KFC, H&M stay capitals.
    return (keep.length ? keep : w.slice(0, 1)).map((x) => NICE[x] || CUT[x] || x).join(' ').replace(/(^|[^A-Za-z0-9'])([a-z])/g, (x, a, c) => a + c.toUpperCase())
      .split(' ').map((x) => (x.length <= 4 && !/^(mr|mrs|ms|dr|st|mt)$/i.test(x) && !/[aeiouy]/i.test(x) && /[a-z]/i.test(x) ? x.toUpperCase() : x)).join(' ');
  }

  // One shop, one name: an alert and a statement often spell it differently, with or without the town.
  // Names that say too little ("Cafe") are left apart.
  const VAGUE = new Set('cafe shop market store restaurant coffee coffeeshop pharmacy spaza garage parking cardpurchase moneyout capitec bankfee noalert payment purchase liquor bakery'.split(' '));
  const shopKey = (m) => { const k = plainLabel(String(m || '')).toLowerCase().replace(/[^a-z0-9]/g, ''); return k.length >= 4 && !VAGUE.has(k) && !/^(from|to|transfer|percent|received)/.test(k) ? k : null; };
  // Every spelling of a shop points to one of them: the one you gave a name or category, otherwise the one seen most.
  function sameShops(names, ov = {}, plan = {}) {
    const count = new Map(); for (const m of names) if (m) count.set(m, (count.get(m) || 0) + 1);
    const groups = new Map(); for (const m of count.keys()) { const k = shopKey(m); if (k) { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(m); } }
    const yours = (m) => ((plan.names || {})[m] ? 4 : 0) + ((plan.cancelled || {})[m] ? 2 : 0) + (ov[m] ? 1 : 0) + ((plan.reviewed || []).includes(m) ? 0.5 : 0), to = new Map();
    for (const g of groups.values()) if (g.length > 1) { const [one] = g.sort((a, b) => yours(b) - yours(a) || count.get(b) - count.get(a) || (a < b ? -1 : 1)); for (const m of g) if (m !== one) to.set(m, one); }
    return to;
  }

  const RULES = [
    ['Cash withdrawal', ['cash withdrawal', 'atm withdrawal', 'atm cash'], ['cash withdrawal']],
    ['Pocket transfer', ['percent', 'transfer to savings', 'transfer from savings', 'savings plan'], []],
    ['Medical aid', ['disc prem', 'discovery health', 'momentum health', 'bonitas', 'medshield'], ['medical aid']],
    ['Gym', ['ceyboxx', 'crossfit', 'virgin active', 'planet fitness'], []],
    ['Betting', ['hollywoodbets', 'yesplay', 'betway', 'supabets', 'lottostar', 'sportingbet'], ['betting']],
    ['Games & fun', ['mr vinyl', 'steam', 'playstation', 'psn', 'oculus', 'meta quest', 'xbox', 'nintendo', 'epic games', 'chess.com', 'riot', 'ster-kinekor', 'ster kinekor', 'sterkinekor', 'nu metro', 'golf', 'gholf', 'kayak', 'aquarium'],
      ['software/games', 'movies', 'sport & hobbies', 'entertainment', 'activities', 'going out']],
    ['Subscriptions', ['netflix', 'spotify', 'apple.com', 'icloud', 'wispr', 'amazon prime', 'microsoft', 'youtube', 'disney', 'showmax', 'dstv', 'uber one', 'claude', 'openai', 'google one'],
      ['subscriptions', 'digital subscriptions']],
    ['Internet & phone', ['wow', 'vodacom', 'mtn', 'telkom', 'cell c', 'rain ', 'afrihost', 'webafrica'], ['cellphone', 'internet']],
    ['Memberships & donations', ['afriforum', 'solidariteit'], ['donations']],
    ['Bank fees', ['notification fee', 'admin fee', 'monthly fee', 'service fee'], ['fees']],
    ['Eating out', ['uber eats', 'mr d', 'kfc', 'mcdonald', 'nando', 'spur', 'steers', 'debonairs', 'wimpy', 'ocean basket', 'vida e', 'caffe', ' cafe', 'coffee', ' coff ', 'restaurant', 'pizza', 'burger', 'sushi', 'grill', 'roman', 'mugg', 'bean', 'wine estate', 'vergelegen', 'blaauwklippen', 'fancy franks', 'tapas', 'bistro', 'kitchen', 'bakery', 'col\'cacchio', 'rocomamas', 'hussar', 'tasha', 'seattle coffee', 'bootlegger', 'pizza hut', 'burger king', 'chicken licken', 'galito', 'fishaways', 'mochachos', 'bar ', 'pub', 'tavern', 'brewery', 'kombuis'], ['restaurants', 'takeaways', 'alcohol']],
    ['Groceries', ['checkers', 'sixty60', 'pick n pay', 'pnp ', 'woolworths', 'spar', 'shoprite', 'usave', 'food lover', 'boxer', 'makro', 'ok foods', 'superspar', 'kwikspar', 'fruit & veg', 'bottle store', 'tops'], ['groceries']],
    ['Fuel & transport', ['rtmc', 'natis', 'engen', 'shell', 'bp ', 'sasol', 'caltex', 'total ', 'uber trip', 'bolt', 'gautrain', 'astron', 'puma ', 'myciti', 'golden arrow', 'parking', 'sanral', 'toll', 'tyre', 'midas', 'autozone'], ['fuel', 'transport', 'parking', 'toll', 'vehicle']],
    ['Health & care', ['clicks', 'dis-chem', 'dischem', 'pharmacy'], ['pharmacy', 'personal care', 'doctors']],
    ['Home', ['builders', 'leroy merlin', 'game stores', 'mr price home', 'crazy store'], ['home', 'furniture', 'garden', 'electricity']],
    ['Clothing', ['h&m', 'cotton on', 'mr price', 'superbalist', 'sportscene', 'totalsports'], ['clothing']],
    ['Online shopping', ['takealot', 'amazon', 'temu', 'shein', 'bash.com'], ['online store']],
    ['Gifts & people', ['payshap', 'immediate payment', 'send cash'], ['digital payments', 'gifts', 'children', 'personal & family']],
  ];

  function categorise(description, bankCategory, amount, overrides = {}, employer = '') {
    const merchant = merchantOf(description);
    if (overrides[merchant]) return overrides[merchant];
    const d = description.toLowerCase(), c = (bankCategory || '').toLowerCase();
    if (employer && d.includes(employer.toLowerCase()) && amount > 0) return 'Salary';
    if (d.includes('percent') || (c.includes('transfer') && d.includes('transfer to') && !d.includes('payshap'))) return 'Pocket transfer';
    if (amount > 0) return c.includes('salary') || c.includes('account payment received') || d.includes('salary') ? 'Salary' : 'Other income';
    if (d.includes('recurring') && d.includes('uber') && !d.includes('eats') && Math.abs(amount) <= 80) return 'Subscriptions';
    for (const [cat, words] of RULES) if (words.some((w) => d.includes(w))) return cat;
    for (const [cat, , bank] of RULES) if (bank.some((w) => c.includes(w))) return cat;
    return 'Other';
  }
  // With a cash wallet, an ATM withdrawal only moves your money into your wallet: the cash you then spend
  // (logged by hand) is the spending. Without one, the withdrawal itself counts as spending.
  let WALLET = false;
  function setCashWallet(on) { WALLET = !!on; }
  const groupOf = (cat) => (cat === 'Cash withdrawal' && WALLET ? 'internal' : GROUPS[cat] || 'wants');


  /* ---------------- pockets, tracked from your transfers ----------------
     Capitec writes a move into a savings pocket as "Transfer to Emergency: Transfer" and a move back as
     "Transfer Received from Emergency: …". Each pocket's balance = the last balance we know for sure
     (a pocket statement, or one you typed) + every transfer in or out since that day. */
  const pnorm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function transferTarget(t) {
    if (/payshap|immediate|payment|cash ?send|airtime|prepaid/i.test(`${t.description || ''} ${t.merchant || ''}`)) return null;
    let m = null; for (const s of [t.description, t.merchant]) if (!m && s) m = String(s).match(/transfer\s+(?:received\s+)?(?:to|from)\s+(.+?)\s*(?::|$|\s{2})/i);
    if (!m) return null;
    const name = m[1].replace(/\s+transfer$/i, '').trim();
    return name && !/^(main|savings?)( account)?$/i.test(name) ? name : null;
  }
  function pocketFor(name, pockets) {
    const n = pnorm(name); if (n.length < 3) return null;
    // Exact names only: an old pocket like "20 Percent Wants" is a different pocket from today's "Wants".
    return pockets.find((p) => [p.name, ...(p.aliases || [])].some((a) => pnorm(a) === n)) || null;
  }

  // A live Capitec alert about moving money between your own accounts: which side is the main account and which is a pocket.
  // Handles "…from MAIN ACCOUNT to EMERGENCY…", "…to GOALS from WANTS…" and "Transfer of R500 to Emergency".
  function pocketMove(text, pockets) {
    const t = String(text || '').replace(/\s+/g, ' ');
    if (!/transfer|moved?\b|saved?\b|savings|pocket/i.test(t) || /payshap|immediate payment|cash ?send/i.test(t)) return null;
    const END = '(?=\\s*(?:;|\\.\\s|,|\\bref\\b|\\bon\\b|\\bavail|\\bbal|$))';
    const side = (n) => { n = String(n || '').replace(/\b(savings?|pocket|plan)\b/gi, ' ').trim(); const p = pocketFor(n, pockets); return p ? p.key : /main|account|transact|cheque/i.test(n) ? 'main' : null; };
    let from = null, to = null, m = t.match(new RegExp('\\bfrom\\s+(.+?)\\s+(?:to|into)\\s+(.+?)' + END, 'i'));
    if (m) { from = side(m[1]); to = side(m[2]); }
    else if ((m = t.match(new RegExp('\\b(?:to|into)\\s+(.+?)\\s+from\\s+(.+?)' + END, 'i')))) { to = side(m[1]); from = side(m[2]); }
    else if ((m = t.match(new RegExp('\\b(?:to|into)\\s+(.+?)' + END, 'i')))) { to = side(m[1]); from = to && to !== 'main' ? 'main' : null; }
    else if ((m = t.match(new RegExp('\\bfrom\\s+(.+?)' + END, 'i')))) { from = side(m[1]); to = from && from !== 'main' ? 'main' : null; }
    if (!from || !to || from === to || (from === 'main' && to === 'main')) return null;
    return {from, to};
  }
  // Which transactions are pocket moves, the money each pocket gained, and pocket names we saw but don't know yet.
  function pocketFlows(tx, pockets, today) {
    const ids = new Map(), flows = new Map(), unknown = new Map(), recent = iso(new Date(D(iso(new Date(today))) - 60 * 864e5));
    for (const t of tx) {
      if (t.between) { const [a, b] = t.between, v = Math.abs(t.amount); ids.set(t.id, a);
        for (const [k, amt] of [[a, -v], [b, v]]) { if (!flows.has(k)) flows.set(k, []); flows.get(k).push({date: t.date, amount: amt, id: t.id, other: k === a ? b : a, time: t.received || ''}); }
        continue; }
      if (t.acct) { if (!flows.has(t.acct)) flows.set(t.acct, []); flows.get(t.acct).push({date: t.date, amount: t.amount, id: t.id, other: 'out', shop: t.merchant, time: t.received || ''}); continue; }
      const name = transferTarget(t); if (!name) continue;
      const p = pocketFor(name, pockets);
      if (p) { ids.set(t.id, p.key); if (!flows.has(p.key)) flows.set(p.key, []); flows.get(p.key).push({date: t.date, amount: -t.amount, id: t.id, time: t.received || ''}); continue; }
      if (t.category === 'Pocket transfer' && t.date >= recent && !/percent/i.test(name)) {
        const k = pnorm(name), u = unknown.get(k) || {name: name.replace(/\b\w/g, (c) => c.toUpperCase()), n: 0, first: t.date, last: t.date, net: 0};
        u.n++; u.net += -t.amount; if (t.date < u.first) u.first = t.date; if (t.date > u.last) u.last = t.date; unknown.set(k, u);
      }
    }
    return {ids, flows, unknown: [...unknown.values()]};
  }
  // Live balance of one pocket. `base`/`at` is the last sure balance; with none we add up every transfer we have.
  function pocketBalance(p, flows) {
    const since = p.at || '0000-00-00', moved = (flows.get(p.key) || []).filter((f) => f.date > since || (f.date === since && p.atTime && f.time && f.time > p.atTime)).reduce((a, f) => a + f.amount, 0);
    const base = p.base != null ? +p.base : p.at ? +p.balance || 0 : 0;
    return Math.round((base + moved) * 100) / 100;
  }
  // A Capitec savings pocket statement: which pocket (from the heading) and its closing balance.
  function pocketStatement(text, pockets) {
    const head = text.slice(0, 1500), closing = money(header(text, 'Closing Balance')), to = toISO(header(text, 'To Date'));
    if (closing == null || !to) return null;
    const hit = pockets.map((p) => ({p, i: Math.max(...[p.name, ...(p.aliases || [])].map((a) => head.toLowerCase().indexOf(String(a).toLowerCase())))}))
      .filter((x) => x.i >= 0).sort((a, b) => b.p.name.length - a.p.name.length)[0];
    return hit ? {key: hit.p.key, name: hit.p.name, closing, to} : {key: null, closing, to};
  }

  /* ---------------- money coach ----------------
     Works out a payday plan from your own history (no setup needed) and finds money leaking away. */
  function coach(tx, plan, today) {
    const R = (v) => 'R' + Math.round(v).toLocaleString('en-US'), r50 = (v) => Math.max(0, Math.round(v / 50) * 50), fm = fullMonths(tx).slice(-3), ms = monthsOf(tx).filter((m) => fm.includes(m.month));
    const avg = (k) => (ms.length ? sum(ms, (m) => m[k]) / ms.length : 0);
    const income = +plan.take_home || Math.round(avg('salary')) || Math.round(avg('income'));
    const rec = recurring(tx).filter((r) => r.status === 'active' && groupOf(r.category) === 'bills');
    const bills = Math.round(Math.max(sum(rec, (r) => r.monthly), avg('bills') * (rec.length ? 0.85 : 1))),  // what still repeats, not what has stopped
       everyday = Math.round(avg('everyday')), wantsAvg = Math.round(avg('wants'));
    const pk = (k) => plan.pockets.find((p) => p.key === k) || null, em = pk('emergency'), yr = pk('yearly'), gl = pk('goals'), wn = pk('wants');
    const essentials = bills + everyday, emTarget = Math.round(essentials * 3 / 1000) * 1000;
    const steps = [], why = {};
    let left = income - bills - everyday - Math.round(income * 0.05);  // keep 5% in the main account as a cushion
    if (income && left > 0) {
      if (em) { const gap = Math.max(0, emTarget - (+em.balance || 0)); const a = gap ? r50(Math.min(gap / 6, left * 0.25)) : 0;
        steps.push({key: em.key, name: em.name, amount: a, why: gap ? `${R(gap)} short of 3 months of essentials (${R(emTarget)})` : `Full: ${R(+em.balance || 0)} covers 3 months of essentials. Nothing needed.`}); left -= a; }
      if (yr) { const te = trueExpenses(plan, today).monthly, a = r50(te || +yr.monthly || income * 0.04);
        steps.push({key: yr.key, name: yr.name, amount: a, why: te ? 'Your yearly bills ÷ 12' : 'For Christmas, birthdays, licence and services, so they never surprise you'}); left -= a; }
      for (const iv of plan.pockets.filter((p) => p.kind === 'invest' && +p.monthly > 0)) { const a = Math.min(+iv.monthly, r50(left));
        steps.push({key: iv.key, name: iv.name, amount: a, why: iv.debit_order ? 'Long-term money, on its own debit order' : 'Long-term money'}); left -= a; }
      if (gl) { const a = r50(Math.min(left * 0.5, !gl.autoM && +gl.monthly > 0 ? +gl.monthly : Infinity));
        steps.push({key: gl.key, name: gl.name, amount: a, why: gl.goal ? `Toward ${gl.goal}${gl.target ? `: ${R(Math.max(0, gl.target - (+gl.balance || 0)))} to go` : ''}` : 'Your next big purchase'}); left -= a; }
      if (wn) { const a = r50(Math.min(left, Math.max(wantsAvg * 0.85, 0)) || left);
        steps.push({key: wn.key, name: wn.name, amount: a, why: wantsAvg ? (a < wantsAvg * 0.5 ? `Fun money for the month. You have been spending ${R(wantsAvg)} a month on wants, so this is a big change` : a < wantsAvg * 0.9 ? `Fun money for the month. You usually spend ${R(wantsAvg)} on wants, so this is a cut of ${R(wantsAvg - a)}` : `Fun money. You usually spend ${R(wantsAvg)}`) : 'Fun money for the month'}); left -= a; }
    }
    // Money leaking away, as a yearly figure.
    const leaks = [], cat = (c) => (fm.length ? sum(tx.filter((t) => t.category === c && !t.passOn && fm.includes(t.date.slice(0, 7))), (t) => -t.amount) / fm.length : 0);
    const fb = feeBook(tx, today); if (fb.yearly >= 180) leaks.push({title: 'Bank fees', yearly: fb.yearly, save: fb.avoidable, tip: fb.list.some((x) => x.key === 'sms') ? 'The SMS alerts are the part you can switch off: the same alerts are free in the Capitec app.' : 'Use card or tap instead of cash withdrawals.'});
    const subs = recurring(tx).filter((r) => r.status === 'active' && r.category === 'Subscriptions');
    const streams = subs.filter((r) => /netflix|showmax|disney|dstv|prime video|amazon prime|youtube premium|spotify|deezer|apple tv|apple music/i.test(r.merchant));
    if (streams.length >= 3) leaks.push({title: `${streams.length} streaming services`, yearly: Math.round(sum(streams, (r) => r.yearly)), save: Math.round(Math.min(...streams.map((r) => r.yearly))), tip: `${streams.map((r) => r.label).join(', ')}. Rotate: keep one at a time and switch monthly.`});
    for (const p of priceRises(tx).slice(0, 3)) leaks.push({title: `${p.label} went up`, yearly: Math.round((p.to - p.from) * 12), tip: `From ${R(p.from)} to ${R(p.to)} a month. Check for a cheaper plan.`});
    const eat = cat('Eating out'); if (eat > 800) leaks.push({title: 'Eating out and takeaways', yearly: Math.round(eat * 12), save: Math.round(eat * 12 / 3), tip: `About ${R(eat)} a month. Cooking one more night a week saves roughly a third.`});
    const small = fm.length ? tx.filter((t) => t.amount < 0 && t.amount > -60 && ['wants', 'everyday'].includes(groupOf(t.category)) && t.category !== 'Groceries' && fm.includes(t.date.slice(0, 7))) : [];
    const smallM = small.length ? sum(small, (t) => -t.amount) / fm.length : 0;
    if (smallM > 300) leaks.push({title: 'Small spends under R60', yearly: Math.round(smallM * 12), tip: `${Math.round(small.length / fm.length)} little buys a month (snacks, coffee, apps). They are easy to miss and add up.`});
    const cashW = cat('Cash withdrawal'); if (cashW > 1000) leaks.push({title: 'Cash you can\'t see', yearly: Math.round(cashW * 12), tip: 'Cash spending is invisible to the app. Log it with + or pay by card where you can.'});
    leaks.forEach((l) => { if (l.save == null) l.save = l.title === 'Small spends under R60' ? Math.round(l.yearly / 2) : l.yearly; });
    leaks.sort((a, b) => b.save - a.save);
    // A bigger pay than usual (December, a bonus): a plan for the extra, so it doesn't disappear into everyday spending.
    const pay = (plan.nextPay && plan.nextPay.date >= iso(new Date(today)) && +plan.nextPay.amount) || +plan.payAmount || 0, extra = income && pay > income * 1.3 ? Math.round(pay - income) : 0;
    let bonus = null;
    if (extra) {
      const b = [], add = (p, share, why) => { if (p && share > 0) b.push({key: p.key, name: p.name, amount: r50(extra * share), why}); };
      const emGap = em ? Math.max(0, emTarget - (+em.balance || 0)) : 0;
      if (emGap) add(em, Math.min(0.4, emGap / extra), 'Top up first: it\'s below 3 months of essentials');
      add(yr, 0.2, 'Christmas, January bills and the long wait to the next payday');
      add(gl, emGap ? 0.4 : 0.6, gl && gl.goal ? `A big step toward ${gl.goal}` : 'Your next big purchase');
      add(wn, 0.1, 'Enjoy some of it, guilt-free');
      bonus = {pay: Math.round(pay), extra, steps: b, keep: Math.max(0, extra - sum(b, (x) => x.amount))};
    }
    // Does your own plan add up? Pay, less what repeats, less groceries and transport, less every move you planned.
    const moves = sum(plan.pockets, (p) => +p.monthly || 0), check = income && moves ? {moves, left: income - bills - everyday - moves} : null;
    return {check, bonus, income, bills, everyday, wantsAvg, emTarget, steps, keep: Math.round(income * 0.05) + Math.max(0, Math.round(left)), leaks, saveable: sum(leaks, (l) => l.save), months: fm.length};
  }
  /* ---------------- plan ---------------- */
  /* A blank plan: no personal numbers. Your own plan lives on your device (or your server). */
  const POCKETS = [
    {key: 'emergency', name: 'Emergency', where: 'Capitec', kind: 'save', balance: 0, target: 25000, monthly: 0, day: null, job: 'Car breaks, medical gap, lost income. Never for things you want.'},
    {key: 'allangray', name: 'Allan Gray tax-free', where: 'Allan Gray', kind: 'invest', balance: 0, target: null, monthly: 0, day: 26, debit_order: true, job: "Long-term money you won't touch for 5+ years. Growth is never taxed."},
    {key: 'goals', name: 'Goals', where: 'Capitec', kind: 'save', balance: 0, target: 0, monthly: 0, day: null, goal: 'Next big purchase', job: 'One big purchase at a time.'},
    {key: 'yearly', name: 'Yearly costs', where: 'Capitec', kind: 'spend', balance: 0, target: 0, monthly: 0, day: null, job: 'Christmas, birthdays, car service, licence, tyres.'},
    {key: 'wants', name: 'Wants', where: 'Capitec', kind: 'spend', balance: 0, target: null, monthly: 0, day: null, job: 'Eating out, games, clothes, friends. Empty means stop.'},
  ];
  const DEFAULT_PLAN = {take_home: 0, payday: 25, employer: '', budget: {bills: 0, everyday: 0, wants: 0, savings: 0}, pockets: POCKETS, moves: [], skip_monthly: {}, done_moves: []};
  const SAMPLE_PLAN = {take_home: 17000, payday: 24, employer: '', budget: {bills: 4300, everyday: 4000, wants: 4300, savings: 4400},
    pockets: POCKETS.map((p) => ({...p, ...({emergency: {balance: 21500, target: 25000}, allangray: {balance: 6000, monthly: 1600},
      goals: {balance: 3200, target: 18000, monthly: 2000, goal: 'New laptop'}, yearly: {balance: 2400, target: 9600, monthly: 800}, wants: {monthly: 4300}})[p.key]})),
    moves: [], skip_monthly: {}, done_moves: []};
  const clonePlan = (p) => JSON.parse(JSON.stringify(p));

  const D = (s) => new Date(s + 'T12:00:00Z');
  const iso = (d) => d.toISOString().slice(0, 10);
  const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  // South African public holidays (a Sunday holiday moves to Monday). Payday moves to the business day before.
  const HOLI = new Map();
  function holidays(y) {
    if (HOLI.has(y)) return HOLI.get(y);
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3),
      h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451),
      em = Math.floor((h + l - 7 * m + 114) / 31) - 1, ed = ((h + l - 7 * m + 114) % 31) + 1, easter = Date.UTC(y, em, ed, 12);
    const set = new Set();
    for (const [mo, da] of [[0, 1], [2, 21], [3, 27], [4, 1], [5, 16], [7, 9], [8, 24], [11, 16], [11, 25], [11, 26]]) {
      const dt = new Date(Date.UTC(y, mo, da, 12)); set.add(iso(dt)); if (dt.getUTCDay() === 0) set.add(iso(new Date(dt.getTime() + 864e5)));
    }
    set.add(iso(new Date(easter - 2 * 864e5))); set.add(iso(new Date(easter + 864e5)));  // Good Friday, Family Day
    HOLI.set(y, set); return set;
  }
  const workday = (d) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !holidays(d.getUTCFullYear()).has(iso(d));
  function paydayOn(y, m, day) { const d = new Date(Date.UTC(y, m, Math.min(day, daysIn(y, m)), 12)); while (!workday(d)) d.setUTCDate(d.getUTCDate() - 1); return d; }
  // The day a repeating charge goes off in a month. The bank runs no debit orders on a Sunday or a public holiday: they go the day after. Card subscriptions charge on any day.
  function billOn(r, y, m) { const b = new Date(Date.UTC(y, m, 1, 12)), d = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), Math.min(r.day, daysIn(b.getUTCFullYear(), b.getUTCMonth())), 12)); while (r.debit && (d.getUTCDay() === 0 || holidays(d.getUTCFullYear()).has(iso(d)))) d.setUTCDate(d.getUTCDate() + 1); return d; }
  function nextPayday(t, day) { const p = paydayOn(t.getUTCFullYear(), t.getUTCMonth(), day); return p >= t ? p : paydayOn(t.getUTCFullYear(), t.getUTCMonth() + 1, day); }
  function addMonths(d, n) { const m = d.getUTCMonth() + n, y = d.getUTCFullYear() + Math.floor(m / 12), mm = ((m % 12) + 12) % 12; return new Date(Date.UTC(y, mm, Math.min(d.getUTCDate(), daysIn(y, mm)), 12)); }

  function project(plan, today, n = 14) {
    const saving = plan.pockets.filter((p) => p.kind === 'save' || p.kind === 'invest');
    const bal = Object.fromEntries(saving.map((p) => [p.key, +p.balance]));
    const pending = plan.moves.filter((m) => !plan.done_moves.includes(m.id)).map((m) => ({...m}));
    const first = nextPayday(today, plan.payday), out = [];
    for (let i = 0; i < n; i++) {
      const pay = addMonths(first, i), ym = iso(pay).slice(0, 7), end = iso(addMonths(pay, 1));
      for (const m of pending) if (!m._done && m.date < end) { if (m.from in bal) bal[m.from] -= m.amount; if (m.to in bal) bal[m.to] += m.amount; m._done = 1; }
      const skip = (plan.skip_monthly || {})[ym] || [];
      for (const p of saving) if (!skip.includes(p.key)) bal[p.key] += p.monthly || 0;
      const row = {month: ym}; let total = 0;
      for (const [k, v] of Object.entries(bal)) { row[k] = Math.round(v); total += v; }
      row.total = Math.round(total); out.push(row);
    }
    return out;
  }

  function checklist(plan, today, ticks = new Set()) {
    let pay = nextPayday(today, plan.payday);
    const lp = plan.lastPay ? D(plan.lastPay) : null, ym = iso(pay).slice(0, 7);
    if (lp && lp <= today && lp < pay && (pay - lp) / 864e5 <= 14) pay = lp;  // this month's salary is already in: the moves are due now
    const skip = (plan.skip_monthly || {})[ym] || [], horizon = iso(addMonths(pay, 1));
    const steps = plan.moves.filter((m) => m.date <= horizon && (m.date >= iso(today) || !plan.done_moves.includes(m.id)))
      .map((m) => ({id: m.id, date: m.date, from: m.from, to: m.to, amount: m.amount, label: m.note, auto: false, done: plan.done_moves.includes(m.id)}));
    for (const p of plan.pockets) {
      if (!p.monthly || skip.includes(p.key)) continue;
      const on = p.day && p.day !== plan.payday ? new Date(Date.UTC(pay.getUTCFullYear(), pay.getUTCMonth(), Math.min(p.day, daysIn(pay.getUTCFullYear(), pay.getUTCMonth())), 12)) : pay;
      const id = `monthly-${p.key}-${ym}`;
      steps.push({id, date: iso(on), from: 'main', to: p.key, amount: p.monthly, label: p.debit_order ? 'Allan Gray debit order' : `Transfer to ${p.name}`, auto: true, done: ticks.has(id)});
    }
    steps.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
    const left = plan.take_home - steps.filter((s) => s.from === 'main' && (s.auto || s.date <= iso(pay))).reduce((a, s) => a + s.amount, 0);
    return {pay, days: Math.max(0, Math.round((pay - today) / 864e5)), steps, left};
  }

  // Money moved from your main account into each pocket since a day, and payday steps ticked off by those transfers.
  function movedIn(flows, since) {
    const m = {}; for (const [k, l] of flows) for (const f of l) if (f.amount > 0 && f.date >= since && (!f.other || f.other === 'main')) m[k] = (m[k] || 0) + f.amount; return m;
  }
  function tickMoves(cl, flows) {
    const from = iso(new Date(cl.pay.getTime() - 2 * 864e5)), m = movedIn(flows, from);
    return {...cl, steps: cl.steps.map((s) => (!s.done && s.auto && s.from === 'main' && s.amount > 0 && (m[s.to] || 0) >= s.amount * 0.95 ? {...s, done: true, seen: true} : s))};
  }

  /* ---------------- insights ---------------- */
  const sum = (a, f = (x) => x) => a.reduce((s, x) => s + f(x), 0);
  const median = (a) => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };

  function monthsOf(tx) {
    const by = new Map();
    for (const t of tx) {
      const g = groupOf(t.category); if (g === 'internal' || t.passOn) continue;  // money you only passed on was never income or spending
      const k = t.date.slice(0, 7); if (!by.has(k)) by.set(k, {month: k, income: 0, salary: 0, spent: 0, bills: 0, everyday: 0, wants: 0});
      const m = by.get(k);
      if (g === 'income') { m.income += t.amount; if (t.category === 'Salary') m.salary += t.amount; }
      else { m.spent -= t.amount; m[g] -= t.amount; }
    }
    return [...by.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v) : v])));
  }
  // What really went out, per category, shop or anything else: a refund takes its purchase off again, like monthsOf does.
  function netBy(rows, key, groups = ['bills', 'everyday', 'wants']) {
    const by = new Map();
    for (const t of rows) if (!t.passOn && groups.includes(groupOf(t.category))) by.set(key(t), (by.get(key(t)) || 0) - t.amount);
    for (const [k, v] of by) if (!(v > 0.005)) by.delete(k);
    return by;
  }
  // The newest month is whole once the calendar has moved on and the rows run to its last days. A statement that stops
  // on the 18th leaves its month half told, however long ago that was. NOW: the day view() was last asked about.
  let NOW = null;
  const fullMonths = (tx) => {
    const ms = [...new Set(tx.map((t) => t.date.slice(0, 7)))].sort(), m = ms[ms.length - 1]; if (!m) return [];
    const end = tx.reduce((a, t) => (t.date > a ? t.date : a), ''), len = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
    return NOW && NOW.slice(0, 7) > m && +end.slice(8, 10) >= len - 4 ? ms : ms.slice(0, -1);
  };

  function categoryAverages(tx, n = 3) {
    tx = tx.filter((t) => !t.oneoff);
    const fm = fullMonths(tx).slice(-n); if (!fm.length) return {months: [], rows: []};
    const tot = new Map(), mer = new Map();
    for (const t of tx) {
      if (!fm.includes(t.date.slice(0, 7))) continue;
      const g = groupOf(t.category); if (g === 'income' || g === 'internal') continue;
      tot.set(t.category, (tot.get(t.category) || 0) - t.amount);
      if (!mer.has(t.category)) mer.set(t.category, new Map());
      const mm = mer.get(t.category); mm.set(t.merchant, (mm.get(t.merchant) || 0) - t.amount);
    }
    const rows = [...tot].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([c, v]) => ({
      category: c, group: groupOf(c), avg: Math.round(v / fm.length),
      top: [...mer.get(c)].filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, s]) => ({merchant: m, label: labelOf(m), avg: Math.round(s / fm.length)})),
    }));
    return {months: fm, rows};
  }

  function recurring(tx, asOf) {
    const rows = tx.filter((t) => t.amount < 0 && !['internal', 'income'].includes(groupOf(t.category)) && !['Bank fees', 'Eating out', 'Groceries', 'Fuel & transport'].includes(t.category));
    if (!rows.length) return [];
    asOf = asOf || D(rows[rows.length - 1].date);
    const by = new Map(); for (const r of rows) { if (!by.has(r.merchant)) by.set(r.merchant, []); by.get(r.merchant).push(r); }
    const subCats = ['Subscriptions', 'Medical aid', 'Gym', 'Internet & phone', 'Memberships & donations'];
    const out = [];
    for (const [merchant, rs] of by) {
      const ma = new Map(); for (const r of rs) ma.set(r.date.slice(0, 7), (ma.get(r.date.slice(0, 7)) || 0) - r.amount);
      if (ma.size < 3) continue;
      const amts = [...ma.values()], typical = median(amts);
      const steady = amts.filter((a) => Math.abs(a - typical) <= Math.max(0.15 * typical, 5)).length / amts.length;
      const d0 = rs[0].description.toLowerCase();
      const isSub = subCats.includes(rs[0].category) || d0.includes('recurring') || d0.includes('debit order');
      if (!isSub && (steady < 0.8 || rs.length / ma.size > 1.2 || ma.size < 4)) continue;
      const last = rs.reduce((a, r) => (r.date > a ? r.date : a), '');
      // Prices and days move: what the next one costs, and when, comes from the last three months. Several charges a month: from all of them.
      const recent = [...ma.keys()].sort().slice(-3), once = rs.length / ma.size <= 1.2, now = once ? median(recent.map((k) => ma.get(k))) : typical;
      out.push({merchant, label: labelOf(merchant), category: rs[rs.length - 1].category, monthly: Math.round(now * 100) / 100,
        yearly: Math.round(now * 12), day: Math.round(median(recent.map((k) => +rs.filter((r) => r.date.startsWith(k)).reduce((a, r) => (r.amount < a.amount ? r : a)).date.slice(8)))),  // the day of the month's biggest one
        last, debit: /debit order|debi ?check/i.test((rs.filter((r) => !r.live).pop() || rs[rs.length - 1]).description || ''),  // alerts word it differently: the statement knows
        status: (asOf - D(last)) / 864e5 > 40 ? 'stopped' : 'active'});
    }
    return out.sort((a, b) => (a.status !== b.status ? (a.status === 'active' ? -1 : 1) : b.monthly - a.monthly));
  }

  function funSpend(tx, n = 6) {
    const fm = fullMonths(tx).slice(-n); if (!fm.length) return {months: [], avg: 0, merchants: []};
    const tot = new Map();
    for (const t of tx) if (fm.includes(t.date.slice(0, 7)) && ['Games & fun', 'Betting'].includes(t.category) && t.amount < 0) tot.set(t.merchant, (tot.get(t.merchant) || 0) - t.amount);
    return {months: fm, avg: Math.round(sum([...tot.values()]) / fm.length),
      merchants: [...tot].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([m, v]) => ({merchant: m, label: labelOf(m), avg: Math.round(v / fm.length)}))};
  }

  function budgetStatus(tx, plan, month) {
    const m = monthsOf(tx).find((r) => r.month === month) || {};
    return ['bills', 'everyday', 'wants'].map((g) => ({group: g, label: g[0].toUpperCase() + g.slice(1), budget: plan.budget[g], spent: Math.round(m[g] || 0)}));
  }

  /* Plain-language nudges: what changed, what's off plan, what to do. */
  function nudges(tx, plan, today) {
    const out = [], R = (v) => 'R' + Math.round(v).toLocaleString('en-US');
    const ms = monthsOf(tx), fm = fullMonths(tx).slice(-3), last3 = ms.filter((m) => fm.includes(m.month));
    if (last3.length) {
      const avg = (k) => sum(last3, (m) => m[k]) / last3.length;
      const wants = avg('wants');
      if (plan.budget.wants && wants > plan.budget.wants) out.push({tone: 'warn', title: `Wants runs ${R(wants - plan.budget.wants)} over plan`, body: `You averaged ${R(wants)} a month on wants over the last ${last3.length} months. The plan is ${R(plan.budget.wants)}.`});
      const over = last3.filter((m) => m.salary && m.spent > m.salary).length;
      if (over) out.push({tone: 'warn', title: `Spending beat salary in ${over} of ${last3.length} months`, body: 'The gap came out of savings or one-off money. The payday transfers stop that from happening quietly.'});
    }
    const cats = categoryAverages(tx).rows.filter((r) => r.group === 'wants');
    if (cats[0]) out.push({tone: 'info', title: `${cats[0].category} is your biggest want: ${R(cats[0].avg)} a month`, body: cats[0].top.slice(0, 3).map((t) => `${t.label} ${R(t.avg)}`).join(', ')});
    const fun = funSpend(tx);
    if (fun.avg > 300) out.push({tone: 'info', title: `Games, hobbies and betting: ${R(fun.avg * 12)} a year`, body: `About ${R(fun.avg)} a month, led by ${fun.merchants.slice(0, 2).map((m) => m.label).join(' and ')}.`});
    const rec = recurring(tx).filter((r) => r.status === 'active');
    const small = rec.filter((r) => r.monthly < 100 && r.category === 'Subscriptions');
    if (small.length) out.push({tone: 'info', title: `${small.length} small subscriptions add up to ${R(sum(small, (r) => r.yearly))} a year`, body: small.map((r) => `${r.label} ${R(r.monthly)}`).join(', ') + '. Keep the ones you use every week.'});
    const g = plan.pockets.find((p) => p.key === 'goals');
    if (g && g.target) {
      const p = project(plan, today, 60), hit = p.find((r) => r.goals >= g.target);
      out.push({tone: 'good', title: hit ? `${g.goal || 'Goal'}: covered by ${monthName(hit.month)}` : `${g.goal || 'Goal'}: more than 5 years away`, body: `Goals gets ${R(g.monthly)} a month toward ${R(g.target)}. Half of any bonus brings it forward.`});
    }
    const e = plan.pockets.find((p) => p.key === 'emergency');
    if (e && e.target && e.balance > e.target * 1.1) out.push({tone: 'info', title: `Emergency holds ${R(e.balance - e.target)} more than it needs`, body: `Its target is ${R(e.target)}. The planned moves put the extra to work in Goals and Allan Gray.`});
    else if (e && e.target && e.balance >= e.target) out.push({tone: 'good', title: 'Emergency fund is full', body: `${R(e.balance)} set aside against a ${R(e.target)} target. It needs no monthly top-up.`});
    return out;
  }

  // Alerts from the newest money moves: a payment far above your usual at that shop, and a balance heading below zero.
  function liveAlerts(tx, liveOpen, fc, today) {
    const out = [], R = (v) => 'R' + Math.round(v).toLocaleString('en-US'), recent = iso(new Date(today.getTime() - 3 * 864e5));
    for (const l of liveOpen) {
      if (l.amount >= 0 || l.date < recent) continue;
      const past = tx.filter((t) => t.amount < 0 && t.merchant === l.merchant).map((t) => -t.amount).sort((a, b) => a - b);
      if (past.length < 3) continue;
      const med = past[Math.floor(past.length / 2)];
      if (-l.amount > Math.max(2 * med, med + 150)) out.push({tone: 'warn', title: `${R(-l.amount)} at ${labelOf(l.merchant)} is ${(-l.amount / med).toFixed(1)}× your usual`, body: `You normally spend about ${R(med)} there (${past.length} visits on your statements). If this wasn't you, call Capitec on 0860 10 20 43.`});
    }
    for (const r of priceRises(tx)) out.push({tone: 'warn', title: `${r.label} went up: ${R(r.from)} → ${R(r.to)}`, body: `From ${MONTHS[+r.month.slice(5) - 1]} it costs ${R(r.to - r.from)} more a month (${R((r.to - r.from) * 12)} a year). Still worth it?`});
    if (fc && fc.low && fc.low.bal < 0) out.push({tone: 'warn', title: `Main account could go below zero on ${fc.low.date.slice(8)} ${MONTHS[+fc.low.date.slice(5, 7) - 1].slice(0, 3)}`, body: `At your usual pace and with the debit orders still to come, it reaches ${R(fc.low.bal).replace('R-', '-R')} before payday. Move money from Wants or slow down for a few days.`});
    return out;
  }
  // Where the money went this pay cycle, by shop.
  function topShops(all, from, to, n = 5) {
    const by = new Map();
    for (const t of all) if (t.date >= from && t.date < to && !t.passOn && ['everyday', 'wants'].includes(groupOf(t.category))) {
      const v = by.get(t.merchant) || {merchant: t.merchant, label: labelOf(t.merchant), category: t.category, total: 0, count: 0}; v.total -= t.amount; if (t.amount < 0) v.count++; by.set(t.merchant, v);
    }
    return [...by.values()].filter((v) => v.count && v.total > 0.005).sort((a, b) => b.total - a.total).slice(0, n);
  }

  // Refunds: money back from a shop you paid before counts against that spending, not as income.
  function refunds(tx) {
    const cat = new Map();
    return tx.map((t) => {
      if (t.inferred) return t;
      if (t.amount < 0) { cat.set(t.merchant, t.category); return t; }
      if (t.category === 'Other income' && cat.has(t.merchant) && !['internal', 'income'].includes(groupOf(cat.get(t.merchant)))) return {...t, category: cat.get(t.merchant), refund: true};
      return t;
    });
  }
  // Capitec's "Refund +R..." alert often names no shop. The shop's own promise (the pending refund alert) names it, or else
  // the last payment of exactly that amount in the 60 days before it. Then it counts against that spending, not as income.
  function nameRefunds(rows, hints, before = []) {
    const used = new Set();
    return rows.map((t) => {
      if (!(t.amount > 0) || t.refund || t.inferred || t.category !== 'Other income') return t;
      const said = /\brefund|\breversal/i.test(`${t.raw || ''} ${t.description || ''}`);  // no word "refund": only the exact amount a shop promised counts as one
      const same = (a) => Math.abs(a - t.amount) < 0.011, ago = (d) => (D(t.date) - D(d)) / 864e5;
      const h = hints.find((x) => x.kind === 'refund' && !used.has(x) && same(x.amount) && ago(x.date) >= 0 && ago(x.date) <= 21);
      const p = h || !said ? null : [...before, ...rows].filter((x) => x.amount < 0 && !used.has(x.id) && same(-x.amount) && ago(x.date) >= 0 && ago(x.date) <= 60 && !['internal', 'income'].includes(groupOf(x.category))).sort((a, b) => (a.date < b.date ? -1 : 1)).pop();
      const from = h || p; if (!from) return t;
      used.add(h || p.id); return {...t, merchant: from.merchant, category: from.category, description: 'Refund', refund: true};
    });
  }
  // Price creep: a repeating charge whose latest amount is higher than the one before.
  function priceRises(tx) {
    const by = new Map();
    for (const t of tx) if (t.amount < 0 && ['Subscriptions', 'Internet & phone', 'Medical aid', 'Gym', 'Memberships & donations', 'Bank fees'].includes(t.category)) {
      const m = by.get(t.merchant) || new Map(); m.set(t.date.slice(0, 7), (m.get(t.date.slice(0, 7)) || 0) - t.amount); by.set(t.merchant, m);
    }
    const out = [];
    for (const [merchant, m] of by) {
      const ms = [...m].sort((a, b) => a[0].localeCompare(b[0])); if (ms.length < 3) continue;
      const [pm, prev] = ms[ms.length - 2], [lm, last] = ms[ms.length - 1];
      if (last > prev * 1.03 && last - prev >= 5 && ms.slice(0, -1).every(([, v]) => Math.abs(v - prev) < prev * 0.03 + 1)) out.push({merchant, label: labelOf(merchant), from: prev, to: last, month: lm, since: pm});
    }
    return out;
  }
  // The same point in earlier pay cycles: how much everyday + wants you had spent by now.
  function samePointBefore(txAll, plan, today, n = 3) {
    const c = cycle(plan, today), elapsed = Math.max(0, c.length - c.days), out = [];
    let start = D(c.start);
    for (let i = 0; i < n; i++) {
      const prevStart = paydayOn(start.getUTCFullYear(), start.getUTCMonth() - 1, plan.payday);
      const to = iso(new Date(prevStart.getTime() + elapsed * 864e5)), sp = spentBetween(txAll, iso(prevStart), to);
      if (txAll.length && txAll[0].date <= iso(prevStart)) out.push(sp.everyday + sp.wants);
      start = prevStart;
    }
    return out.length ? Math.round(out.reduce((a, b) => a + b, 0) / out.length) : null;
  }

  // A month in review: in, out, against the month before, and what moved most.
  // A month still running is compared with the same days of the month before (1-10 Dec against 1-10 Nov), never a whole month.
  function monthReview(txAll, month, today) {
    const ms = monthsOf(txAll), i = ms.findIndex((m) => m.month === month), cur = ms[i], prev = i > 0 ? ms[i - 1] : null;
    if (!cur) return null;
    const upto = today && iso(today).slice(0, 7) === month ? +iso(today).slice(8, 10) : 31, inDays = (t) => +t.date.slice(8, 10) <= upto;
    const cats = (mo) => netBy(txAll.filter((t) => t.date.startsWith(mo) && inDays(t)), (t) => t.category);
    const prevPart = prev && upto < 31 ? monthsOf(txAll.filter((t) => t.date.startsWith(prev.month) && inDays(t)))[0] : prev;
    const a = cats(month), b = prev ? cats(prev.month) : new Map(), all = new Set([...a.keys(), ...b.keys()]);
    const moves = [...all].map((c) => ({category: c, now: Math.round(a.get(c) || 0), before: Math.round(b.get(c) || 0)})).map((x) => ({...x, diff: x.now - x.before})).sort((x, y) => y.diff - x.diff);
    const shops = netBy(txAll.filter((t) => t.date.startsWith(month)), (t) => t.merchant, ['everyday', 'wants']);
    return {month, income: Math.round(cur.income), spent: Math.round(cur.spent), prevSpent: prev ? Math.round(prevPart ? prevPart.spent : 0) : null, prevMonth: prev ? prev.month : null, upto: upto < 31 ? upto : null,
      up: moves.filter((x) => x.diff > 0).slice(0, 3), down: moves.filter((x) => x.diff < 0).slice(-3).reverse(),
      top: [...shops].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([m, v]) => ({label: labelOf(m), amount: Math.round(v)}))};
  }
  // What if you saved more each month: when each goal would be reached.
  function whatIf(plan, today, extra, key = 'goals') {
    const p2 = clonePlan(plan); const pk = p2.pockets.find((x) => x.key === key); if (pk) pk.monthly = (+pk.monthly || 0) + extra;
    return goalDates(p2, today);
  }
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const monthName = (ym) => MONTHS[+ym.slice(5, 7) - 1] + ' ' + ym.slice(0, 4);

  /* ---------------- one call: statement → app data ---------------- */
  function toTransactions(stmt, overrides = {}, employer = '') {
    const out = stmt.txns.map((t) => {
      const total = +(t.amount + t.fee).toFixed(2);
      return {id: [t.date, total, t.balance].join('|'), date: t.date, description: t.description, merchant: merchantOf(t.description),
        bankCategory: t.bankCategory, category: categorise(t.description, t.bankCategory, t.amount, overrides, employer), amount: total, balance: t.balance};
    });
    // No employer set: a payer who pays you R3,000+ in at least two different months is your salary.
    if (!employer) {
      const months = new Map();
      for (const t of out) if (t.amount >= 3000 && t.category === 'Other income') { if (!months.has(t.merchant)) months.set(t.merchant, new Set()); months.get(t.merchant).add(t.date.slice(0, 7)); }
      for (const t of out) if (t.category === 'Other income' && t.amount >= 3000 && (months.get(t.merchant)?.size || 0) >= 2 && !overrides[t.merchant]) t.category = 'Salary';
    }
    return out;
  }
  function merge(existing, incoming) {
    const seen = new Set(existing.map((t) => t.id)); let added = 0;
    const out = existing.slice();
    for (const t of incoming) if (!seen.has(t.id)) { out.push(t); seen.add(t.id); added++; }
    out.sort((a, b) => a.date.localeCompare(b.date));
    return {tx: out, added};
  }


  /* ---------------- v2: pay cycles, live entries, safe-to-spend, forecast ---------------- */
  // The current pay cycle runs from the last payday up to (not including) the next one.
  function cycle(plan, today) {
    let next = nextPayday(today, plan.payday), start;
    if (iso(next) === iso(today)) { start = today; next = paydayOn(today.getUTCFullYear(), today.getUTCMonth() + 1, plan.payday); }
    else { start = paydayOn(today.getUTCFullYear(), today.getUTCMonth(), plan.payday); if (start > today) start = paydayOn(today.getUTCFullYear(), today.getUTCMonth() - 1, plan.payday); }
    // Salary doesn't always land on payday (December!). An early salary starts the new cycle the day it lands,
    // and a salary you've told the app to expect early ends this cycle that day.
    const lp = plan.lastPay ? D(plan.lastPay) : null, np = plan.nextPay && plan.nextPay.date ? D(plan.nextPay.date) : null, day = 864e5;
    if (lp && lp <= today) {
      if (lp < next && lp > start && (next - lp) / day <= 14) { start = lp; next = paydayOn(next.getUTCFullYear(), next.getUTCMonth() + 1, plan.payday); }
      else if (lp < start && (start - lp) / day <= 14) start = lp;
    }
    if (np && np > today && np < next) next = np;
    return {start: iso(start), end: iso(next), days: Math.max(0, Math.round((next - today) / 864e5)), length: Math.round((next - start) / 864e5),
      planStarted: !plan.start || iso(today) >= plan.start};
  }

  // "R1 234,50", "R 89.99", "ZAR 1,234.50", 250 -> 1234.5, 89.99, 1234.5, 250
  function amountOf(v) {
    if (typeof v === 'number') return Math.abs(v);
    let x = String(v || '').replace(/[^\d.,]/g, '');
    if (/,\d{2}$/.test(x)) x = x.replace(/[.\s]/g, '').replace(',', '.'); else x = x.replace(/,/g, '');
    return Math.abs(parseFloat(x));
  }
  // Read a bank notification. Capitec writes e.g. "Purchase -R612.00 from MAIN ACCOUNT; Ref BEX VERGELEGEN Cape Town ZA;
  // Avail R2 870.11; 20-Nov." The shop is the Ref, "from MAIN ACCOUNT" is your own account, Avail is your balance after.
  // Returns null for anything without an amount (OTPs, logins, promotions).
  // Not every Capitec alert is money that moved. declined: nothing left the account. refund: promised, not here yet.
  // confirm: the proof of a payment that has its own alert. prompt: a card purchase waiting for your approval.
  function alertKind(text) {
    const t = String(text || '');
    if (/\b(was|were|been|is) (declined|unsuccessful|rejected|not (approved|successful))\b|declined transaction/i.test(t)) return 'declined';
    if (/pending refund|refund is pending/i.test(t)) return 'refund';
    if (/\bhas made a payment of\b.*\bto account\b/i.test(t)) return 'confirm';
    if (/\babout to make a purchase\b/i.test(t)) return 'prompt';
    return 'money';
  }
  // The amount and shop in a declined, promised-refund or approval alert.
  function alertFacts(raw) {
    const t = String(raw || '').replace(/\s+/g, ' '), a = t.match(/R\s?(\d+(?:[ ,\u00a0]\d{3})*(?:[.,]\d{2})?)/i), w = t.match(/\b(?:requested from|purchase of R[\s\d.,]+ at|at)\s+(.+?)(?=\s+(?:was|on|for)\b|[;,]|\. |$)/i);
    return a ? {amount: amountOf(a[1]), merchant: merchantOf(w ? w[1] : 'capitec')} : null;
  }
  function readNotification(title, body) {
    const t = (String(title || '') + ' ' + String(body || '')).replace(/\s+/g, ' ').trim();
    if (/declined|refund/.test(alertKind(t))) return null;
    if (/\b(OTP|one[- ]time pin|log ?in|sign(ed)? in|password|verification code)\b/i.test(t)) return null;
    const NUM = '(-?\\d+(?:[ ,\\u00a0]\\d{3})*(?:[.,]\\d{2})?)(?!\\d)';
    const av = t.match(new RegExp('\\b(?:avail(?:able)?|bal(?:ance)?)\\b[^R\\d;-]{0,14}(-?)\\s?R\\s?' + NUM, 'i'));
    const core = av ? t.replace(av[0], ' ') : t;
    // Adverts carry amounts too ("a credit solution of up to R500 000"). Real Capitec alerts report your balance (Avail);
    // without one, sales wording means it's a promotion, never money that moved.
    // "Confirm Payment: You'll be paying R716.98 to Sixty60" asks you to approve; the real alert follows with Avail.
    if (!av && /\b(you(['’]ll| will) be paying|confirm (this |your )?payment|approve (this|the) payment)\b/i.test(t)) return null;
    if (!av && /\bup to R|\b(offer|offers|qualify|qualif(ies|ied)|pre-?approved|apply now|loan|credit (limit|solution|facility)|we['’]ll call|personali[sz]ed|promotion|competition|stand a chance|win\b|cashback|rewards?)\b/i.test(t)) return null;
    const m = core.match(new RegExp('([+-]?)\\s?R\\s?' + NUM.replace('(-?', '(')));
    if (!m) return null;
    // "R50 100 Main Rd": a space-grouped number without cents is ambiguous, so keep only the first group.
    const raw = / \d{3}/.test(m[2]) && !/[.,]\d{2}$/.test(m[2]) ? m[2].split(' ')[0] : m[2];
    const amount = amountOf(raw);
    const direction = m[1] === '-' ? 'out' : m[1] === '+' ? 'in'
      : /money in|received|deposit|credited|paid (you|into)|payment from|salary|refund|reversal/i.test(core) ? 'in' : 'out';
    const OWN = /^(main|savings?|save|my|your)\b|\baccount$|pocket/i;
    let shop = (core.match(/\bRef(?:erence)?[:.]?\s+([^;]+?)\s*(?=;|$)/i) || [])[1] || '';
    if (!shop) for (const w of ['at', 'to', 'from', 'by']) {
      const x = core.match(new RegExp('\\b' + w + '\\s+(.+?)(?=\\s+(?:on|for|using|with|ref|from|to|into)\\b|[.,;]|$)', 'i'));
      if (x && !OWN.test(x[1].trim())) { shop = x[1]; break; }
    }
    const own = !shop && /transfer/i.test(core) && core.match(/\bto\s+([^;.,]+?)\s*(?=[;.,]|$)/i);
    if (own) shop = 'Transfer to ' + own[1].toLowerCase();
    shop = shop.replace(/\(.*?\)/g, '').replace(/\s+[A-Z]{2}$/, '').trim().slice(0, 80) || String(title || '').trim() || 'Capitec';
    return {amount, direction, merchant: shop, avail: av ? (av[1] === '-' || av[2].startsWith('-') ? -1 : 1) * amountOf(av[2]) : null};
  }

  // Live entries (Apple Pay taps, notifications) become provisional transactions until a statement covers them.
  // The shop is re-read from the original notification, and the category is learnt from your statement history.
  function liveToTx(live, overrides = {}, history = [], employer = '') {
    const known = new Map();
    for (const t of history) if (t.amount < 0 && t.category && t.category !== 'Other') {
      const k = merchantOf(t.description || ''); known.set(k, t.category); known.set(k.split(' ').slice(0, 2).join(' '), t.category); if (k.split(' ')[0].length > 3) known.set('w:' + k.split(' ')[0], t.category);
    }
    // The Apple Pay Shortcut can hand over "R89,99" as 8999 (the comma lost). When the same purchase also came in
    // as a Capitec alert, that copy is exactly 100x one of them: drop it rather than count R8,999 of spending.
    const at = (l) => new Date(l.received || 0).getTime(), kinds = new Map(live.map((l) => [l.id, l.raw ? alertKind(l.raw) : 'money']));
    live = live.filter((l) => {
      const k = kinds.get(l.id);
      if (l.raw && l.source === 'capitec' && !readNotification('', l.raw)) return false;  // declined, promised refunds, adverts
      if (k !== 'confirm' && k !== 'prompt') return true;
      // The real alert for the same amount came too: that one counts, this one doesn't.
      return !live.some((x) => x !== l && kinds.get(x.id) === 'money' && (x.direction || 'out') === (l.direction || 'out') && Math.abs(+x.amount - +l.amount) < 0.011 && Math.abs(at(x) - at(l)) <= 30 * 6e4);
    });
    const caps = live.filter((l) => l.raw && readNotification('', l.raw));
    live = live.filter((l) => {
      if (l.raw && readNotification('', l.raw)) return true;
      const a = Math.abs(+l.amount), day = (l.date || '').slice(0, 10);
      return !caps.some((c) => (c.date || '').slice(0, 10) === day && Math.abs(Math.abs(+c.amount) * 100 - a) < 0.6 && a >= 100);
    });
    return live.map((l) => {
      const n = l.raw ? readNotification('', l.raw) : null;
      // Capitec's own words beat whatever number the phone passed along.
      const amount = (l.direction === 'in' ? 1 : -1) * Math.abs(n && n.amount > 0 ? n.amount : +l.amount), d = (l.date || '').slice(0, 10);
      const desc = String((n && n.merchant !== 'Capitec' && n.merchant) || l.merchant || 'Card purchase'), merchant = merchantOf(desc);
      let category = categorise(desc, '', amount, overrides, employer);
      if (category === 'Other' && !overrides[merchant]) category = known.get(merchant) || known.get(merchant.split(' ').slice(0, 2).join(' ')) || known.get('w:' + merchant.split(' ')[0]) || category;
      // A payment to a person: Capitec's alert has a name with no country behind it, where a shop has one.
      if (category === 'Other' && !overrides[merchant] && amount < 0 && /\bPayment -R[^;]*;\s*Ref [A-Za-z][A-Za-z .'-]+(\([^)]*\))?;/.test(l.raw || '') && !/;\s*Ref [^;]*\s[A-Z]{2};/.test(l.raw)) category = 'Gifts & people';
      return {id: 'live:' + l.id, liveId: l.id, date: d, description: desc, merchant, bankCategory: '', category, amount, balance: null,
        live: true, raw: l.raw || '', source: l.source || 'live', received: l.received || '', avail: n && n.avail != null ? n.avail : null, ...(/pre[- ]?auth/i.test(l.raw || '') ? {hold: true} : {})};
    });
  }
  // A live entry is covered by the statement when the same amount appears 0-4 days later.
  // A live amount that is far outside anything you normally pay is probably misread (a lost comma makes R89,99 into
  // R8,999). Flag it: it stays out of your budget until a statement confirms the real amount.
  function flagSuspect(liveTx, history) {
    const outs = history.filter((t) => t.amount < 0 && t.category !== 'Pocket transfer').map((t) => -t.amount).sort((a, b) => a - b);
    const p95 = outs.length >= 20 ? outs[Math.floor(outs.length * 0.95)] : 3000, big = Math.max(5000, p95 * 4);
    return liveTx.map((t) => {
      if (t.amount >= 0 || t.fixed || t.category === 'Pocket transfer' || t.between) return t;
      const a = -t.amount, fromBank = t.raw && readNotification('', t.raw);
      // Capitec's own alert (it reports your balance after) is trusted. Anything else this big waits for the statement.
      if (fromBank && fromBank.avail != null) return t;
      return a > big ? {...t, suspect: true, oneoff: true, why: `R${Math.round(a).toLocaleString('en-US')} is far above anything you usually pay. Probably misread (R${(a / 100).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}?). Not counted until your statement confirms it.`} : t;
    });
  }
  // The bank adds its fee to a statement row (R100 becomes R103), and card payments can take days to reach a statement.
  const alike = (a, b) => { const n = (x) => pnorm(String(x || '').replace(/^(yoco|payfast|dl|zapper|snapscan|sq|ikhokha|pp|ap|wl|ik) /, '')).slice(0, 5); return n(a).length > 2 && n(a) === n(b); };
  function reconcile(tx, live) {
    const lastStmt = tx.length ? tx[tx.length - 1].date : '', used = new Set(), hits = new Map(), matched = [], open = [], pairs = [];
    const own = (l) => l.between || l.acct, days = (t, l) => (D(t.date) - D(l.date)) / 864e5;
    const pass = (ok) => { for (const l of live) { if (own(l) || hits.has(l)) continue; const hit = tx.findIndex((t, i) => !used.has(i) && t.date >= l.date && ok(t, l, days(t, l))); if (hit >= 0) { used.add(hit); hits.set(l, hit); } } };
    const same = (t, l) => Math.abs(t.amount - l.amount) < 0.011;
    pass((t, l, d) => d <= 4 && same(t, l));
    pass((t, l, d) => d <= 8 && same(t, l) && alike(t.merchant, l.merchant));
    pass((t, l, d) => d <= 8 && l.amount < 0 && l.amount - t.amount > 0.5 && l.amount - t.amount <= 15.01 && Math.abs(l.amount - t.amount - Math.round(l.amount - t.amount)) < 0.005 && alike(t.merchant, l.merchant));
    pass((t, l, d) => d <= 8 && l.hold && t.amount < 0 && Math.abs(t.amount - l.amount) <= Math.abs(l.amount) * 0.3 && alike(t.merchant, l.merchant));  // a card hold: the final amount can differ
    const cut = lastStmt ? iso(new Date(D(lastStmt).getTime() - 5 * 864e5)) : '';
    for (const l of live) {
      // Pocket-only money is never on your main account statement, so a statement can't confirm or replace it.
      if (own(l)) { open.push(l); continue; }
      if (hits.has(l)) { matched.push(l); pairs.push([l, tx[hits.get(l)]]); }
      else if (!lastStmt || l.date >= lastStmt) open.push(l);
      // A card payment from the last few days before the statement ends, not on it yet: still on its way, so it still counts.
      else if (l.amount < 0 && l.avail != null && l.date >= cut && /purchase|pre[- ]?auth/i.test(l.raw || '')) open.push(l);
      else matched.push(l); // older than the statement and never matched: the statement is the truth
    }
    return {open, matched, pairs};
  }
  // The balance a statement ends on. Rows of one day can come in any order: the last one is the row no other row starts from.
  function endBalance(tx) {
    const rows = tx.filter((t) => t.balance != null), day = rows.length ? rows[rows.length - 1].date : null, of = rows.filter((t) => t.date === day);
    if (!of.length) return null;
    const ends = of.filter((t) => !of.some((x) => x !== t && Math.abs(x.balance - (x.full != null ? x.full : x.amount) - t.balance) < 0.006));
    return {date: day, balance: (ends.length === 1 ? ends[0] : of[of.length - 1]).balance};
  }
  // The live entries a statement now covers (safe to drop once it is saved).
  function covered(tx, live, overrides, plan) {
    const ids = reconcile(tx, liveToTx(live, overrides, [], (plan || {}).employer).map((x) => livePocket(x, (plan || {}).pockets || []))).matched.map((l) => l.liveId), gone = new Set(ids);
    // Capitec's second alert for the same payment ("has made a payment", "about to make a purchase") goes with it, or it would count on its own.
    const at = (l) => new Date(l.received || 0).getTime(), copy = (l) => l.raw && /^(confirm|prompt)$/.test(alertKind(l.raw));
    for (const l of live) if (!gone.has(l.id) && copy(l) && live.some((x) => x !== l && gone.has(x.id) && !copy(x) && (x.direction || 'out') === (l.direction || 'out') && Math.abs(+x.amount - +l.amount) < 0.011 && Math.abs(at(x) - at(l)) <= 30 * 6e4)) ids.push(l.id);
    return ids;
  }
  // What you set on an alert (category, name, tag, one-off) moves to the statement row that takes its place.
  // Returns only what changes: {plan?, overrides?}.
  function carryOver(tx, live, overrides = {}, plan = {}) {
    const ov = {...overrides}, p = {tags: {...plan.tags}, oneoff: {...plan.oneoff}, names: {...plan.names}, cancelled: {...plan.cancelled}}; let o = false, c = false;
    for (const [l, t] of reconcile(tx, liveToTx(live, overrides, [], plan.employer).map((x) => livePocket(x, plan.pockets || []))).pairs) {
      for (const k of ['tags', 'oneoff']) if (p[k][l.id] != null) { if (p[k][t.id] == null) p[k][t.id] = p[k][l.id]; delete p[k][l.id]; c = true; }
      if (l.merchant === t.merchant) continue;
      if (ov[l.merchant] && !ov[t.merchant]) { ov[t.merchant] = ov[l.merchant]; o = true; }
      for (const k of ['names', 'cancelled']) if (p[k][l.merchant] && !p[k][t.merchant]) { p[k][t.merchant] = p[k][l.merchant]; c = true; }
    }
    return {...(o ? {overrides: ov} : {}), ...(c ? {plan: {...plan, ...Object.fromEntries(Object.entries(p).filter(([k, v]) => plan[k] || Object.keys(v).length))}} : {})};
  }
  // The day your salary landed: your employer's latest payment in the last 45 days. An early December salary starts the new pay cycle early.
  function salaryLanded(all, plan, today) {
    const since = iso(new Date(today.getTime() - 45 * 864e5)), usual = +plan.take_home || 0;
    const hit = all.filter((x) => x.category === 'Salary' && x.date >= since && x.date <= iso(today) && x.amount >= Math.max(3000, usual * 0.6)).pop();
    return hit ? {date: hit.date, amount: hit.amount} : null;
  }
  const allTx = (tx, liveOpen) => [...tx, ...liveOpen].sort((a, b) => a.date.localeCompare(b.date));

  function spentBetween(tx, from, to) {
    const out = {bills: 0, everyday: 0, wants: 0};
    for (const t of tx) if (t.date >= from && t.date < to && !t.oneoff) { const g = groupOf(t.category); if (g in out) out[g] -= t.amount; }
    for (const k in out) out[k] = Math.round(out[k]);
    return out;
  }

  // The charges still running, judged with the newest alerts too: one that stopped after your last statement isn't
  // expected any more. Without live alerts the statement alone decides.
  function running(tx, extra = []) {
    const act = recurring(tx).filter((r) => r.status === 'active'); if (extra.filter((t) => t.live && !t.inferred).length < 5) return act;
    const now = new Map(recurring([...tx, ...extra].sort((a, b) => a.date.localeCompare(b.date))).map((r) => [r.merchant, r]));
    return act.filter((r) => (now.get(r.merchant) || r).status !== 'stopped').map((r) => { const n = now.get(r.merchant); return n ? {...r, day: n.day, monthly: n.monthly, yearly: n.yearly, last: n.last} : r; });  // debit stays: alerts don't say it the statement's way
  }
  // A bill due on the 1st can go off on the 31st: the same amount from the same place up to four days early is that bill.
  const paidEarly = (t, r, d) => { const n = (d - D(t.date)) / 864e5; return t.amount < 0 && n > 0 && n <= 4 && Math.abs(-t.amount - r.monthly) <= Math.max(5, r.monthly * 0.2); };
  // Due in the last few days and not seen going off yet. Only your alerts can say so, a statement is always old.
  const LATE_DAYS = 6;
  function lateBills(tx, extra, today) {
    if (extra.filter((t) => t.live && !t.inferred).length < 5) return [];
    const now = iso(today), end = tx.length ? tx[tx.length - 1].date : '', from = iso(new Date(today.getTime() - LATE_DAYS * 864e5));
    return upcoming(tx, from, now, extra).filter((b) => b.date > end).map((b) => ({...b, late: true, days: Math.round((today - D(b.date)) / 864e5)}));
  }
  // Next date each active repeating charge is due, inside [from, to).
  function upcoming(tx, from, to, extra = []) {
    const out = [], f = D(from), tEnd = D(to);
    for (const r of running(tx, extra)) {
      for (let k = -1; k < 4; k++) {  // from last month: a bill on the 31st can move into this one
        const ym = iso(new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() + k, 1, 12))).slice(0, 7), d = billOn(r, f.getUTCFullYear(), f.getUTCMonth() + k), was = iso(billOn(r, f.getUTCFullYear(), f.getUTCMonth() + k - 1));  // was: last month's, which may have moved into this month
        if (d >= f && d < tEnd && ![...tx, ...extra].some((t) => t.merchant === r.merchant && ((t.date.slice(0, 7) === ym && t.date !== was) || t.date === iso(d) || paidEarly(t, r, d)))) out.push({date: iso(d), label: r.label, amount: r.monthly, category: r.category, merchant: r.merchant, month: ym});
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  // A long cycle (early December salary to late January) needs more than one month's budget.
  const stretch = (c) => (c.length > 33 ? c.length / 30.4 : 1), cycleBudget = (plan, c) => Math.round(((plan.budget.everyday || 0) + (plan.budget.wants || 0)) * stretch(c));
  // How much you can spend per day until payday and stay on plan (Everyday + Wants budgets for this cycle).
  function safeToSpend(txAll, plan, today) {
    const c = cycle(plan, today), spent = spentBetween(txAll, c.start, c.end);
    const budget = cycleBudget(plan, c);
    const left = budget - spent.everyday - spent.wants;
    const days = Math.max(1, c.days);
    // Weekend weighting: Friday to Sunday get more (plan.weekend, e.g. 1.5), Monday to Thursday less, same total.
    const wk = Math.max(1, +plan.weekend || 1), wOf = (d) => ([0, 5, 6].includes(d.getUTCDay()) ? wk : 1);
    let wsum = 0; for (let i = 0; i < days; i++) wsum += wOf(new Date(today.getTime() + i * 864e5));
    const share = wOf(today) / wsum, flexible = Math.max(0, Math.floor(left * share));
    // Steady mode: the same allowance every day; what you don't use is kept aside (for savings on payday).
    const steadyDay = Math.floor(budget / Math.max(1, c.length) * (wk > 1 ? wOf(today) * c.length / Array.from({length: c.length}, (_, i) => wOf(new Date(D(c.start).getTime() + i * 864e5))).reduce((a, b) => a + b, 0) : 1));
    const elapsed = Math.max(0, c.length - c.days), ahead = Math.round(budget * elapsed / Math.max(1, c.length) - spent.everyday - spent.wants);
    const steady = plan.daily === 'steady';
    const income = +plan.take_home || 0, suspect = budget > 0 && (spent.everyday + spent.wants) > Math.max(budget * 4, income * 1.5, 20000);
    return {suspect, cycle: c, spent, budget, left: Math.round(left), perDay: steady ? Math.max(0, Math.min(steadyDay, Math.floor(left / days) * 3)) : flexible, days, over: budget > 0 && left < 0, unset: !(budget > 0), ahead, mode: steady ? 'steady' : 'rollover'};  // no budget yet: never "over"
  }

  // Main account balance from today to payday: known bills on their dates plus your usual daily spending.
  function forecast(tx, liveOpen, plan, today, habit = tx) {  // habit: everything up to now, so your usual day isn't judged on an old statement
    const last = endBalance(tx);
    if (!last) return null;
    const c = cycle(plan, today);
    // Capitec's own "Avail" figure in the newest notification beats statement + live arithmetic.
    liveOpen = liveOpen.filter((l) => !l.between && !l.acct);  // pocket → pocket moves never touch the main account
    let k = -1; liveOpen.forEach((l, i) => { if (l.avail != null && l.date > last.date) k = i; });  // an alert from before the statement's end is older than its balance
    let bal = k >= 0 ? liveOpen[k].avail + liveOpen.slice(k + 1).reduce((a, l) => a + l.amount, 0) : last.balance + liveOpen.reduce((a, l) => a + l.amount, 0);
    const start = Math.round(bal * 100) / 100, bankAsOf = k >= 0 ? liveOpen[k].received || liveOpen[k].date : null;
    const fm = fullMonths(habit).slice(-3), ms = monthsOf(habit.filter((t) => !t.oneoff)).filter((m) => fm.includes(m.month));
    const daily = ms.length ? ms.reduce((a, m) => a + m.everyday + m.wants, 0) / ms.reduce((a, m) => a + daysIn(+m.month.slice(0, 4), +m.month.slice(5) - 1), 0) : 0;
    const from = iso(today) > last.date ? iso(today) : last.date;
    const bills = [...(from === iso(today) ? lateBills(tx, liveOpen, today) : []), ...upcoming(tx, from, c.end, liveOpen)], pts = [{date: from, bal: Math.round(bal)}];
    for (let d = D(from); iso(d) < c.end;) {
      d = new Date(d.getTime() + 864e5); const ds = iso(d);
      // What is due today or running late hasn't left the balance yet: it goes with the first day.
      bal -= daily; for (const b of bills) if (b.date === ds || (b.date <= from && pts.length === 1)) bal -= b.amount;
      pts.push({date: ds, bal: Math.round(bal)});
    }
    const low = pts.reduce((a, p) => (p.bal < a.bal ? p : a), pts[0]);
    return {points: pts, low, end: pts[pts.length - 1], daily: Math.round(daily), bills, start, asOf: last.date, bankAsOf};
  }

  // Two devices changed the same settings: keep both changes. base = what both started from, mine = this device,
  // theirs = what is stored now. Only a clash on the very same setting is decided, for this device.
  function merge3(base, mine, theirs) {
    const str = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x)), eq = (a, b) => str(a) === str(b);
    if (eq(mine, theirs) || eq(theirs, base)) return mine; if (eq(mine, base)) return theirs;
    const obj = (v) => v && typeof v === 'object' && !Array.isArray(v), idOf = (x) => (obj(x) ? x.id ?? x.key : null);
    if (obj(mine) && obj(theirs)) {
      const b = obj(base) ? base : {}, out = {}, has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
      for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
        if (k === '__proto__') continue;
        if (has(mine, k) && has(theirs, k)) out[k] = merge3(has(b, k) ? b[k] : null, mine[k], theirs[k]);
        else if (has(mine, k)) { if (!has(b, k) || !eq(mine[k], b[k])) out[k] = mine[k]; }  // gone there: stays gone unless changed here
        else if (!has(b, k) || !eq(theirs[k], b[k])) out[k] = theirs[k];
      }
      return out;
    }
    if (Array.isArray(mine) && Array.isArray(theirs)) {
      const b = Array.isArray(base) ? base : [], all = [...b, ...mine, ...theirs];
      if (all.every((x) => x == null || typeof x !== 'object')) return [...mine.filter((x) => theirs.includes(x) || !b.includes(x)), ...theirs.filter((x) => !mine.includes(x) && !b.includes(x))];
      if (all.every((x) => idOf(x) != null)) {
        const map = (l) => new Map(l.map((x) => [String(idOf(x)), x])), B0 = map(b), M = map(mine), T = map(theirs), out = [];
        for (const [k, x] of M) if (T.has(k)) out.push(merge3(B0.get(k) ?? null, x, T.get(k))); else if (!B0.has(k) || !eq(x, B0.get(k))) out.push(x);
        for (const [k, x] of T) if (!M.has(k) && (!B0.has(k) || !eq(x, B0.get(k)))) out.push(x);
        return out;
      }
    }
    return mine;
  }

  // Repeating charges that first appeared in the last 75 days.
  function newCharges(tx) {
    const last = tx.length ? D(tx[tx.length - 1].date) : null; if (!last) return [];
    return recurring(tx).filter((r) => {
      if (r.status !== 'active') return false;
      const first = tx.find((t) => t.merchant === r.merchant);
      return first && (last - D(first.date)) / 864e5 <= 75;
    });
  }

  // When each goal is reached, from the projection.
  function goalDates(plan, today) {
    const p = project(plan, today, 72);
    return plan.pockets.filter((x) => x.kind !== 'spend' && x.target).map((x) => {
      const hit = x.balance >= x.target ? {month: iso(today).slice(0, 7)} : p.find((r) => r[x.key] >= x.target);
      return {key: x.key, name: x.name, goal: x.goal || '', target: x.target, balance: x.balance, month: hit ? hit.month : null, done: x.balance >= x.target};
    });
  }

  function weekSummary(txAll, today) {
    const end = iso(new Date(today.getTime() + 864e5)), start = iso(new Date(today.getTime() - 6 * 864e5));
    const wk = txAll.filter((t) => t.date >= start && t.date < end && !t.passOn && ['bills', 'everyday', 'wants'].includes(groupOf(t.category)));
    const by = new Map(); for (const t of wk) by.set(t.merchant, (by.get(t.merchant) || 0) - t.amount);
    return {start, end, spent: Math.round(wk.reduce((a, t) => a - t.amount, 0)), count: wk.length,
      top: [...by].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([m, v]) => ({label: labelOf(m), amount: Math.round(v)}))};
  }

  // Costs that look yearly in your own payments and aren't in the plan yet: licences and renewals, or the same shop and
  // about the same amount a year apart. Only suggestions: nothing is added until you tap.
  function yearlyIdeas(all, plan, today) {
    const have = (plan.annual || []).filter((a) => a && +a.amount > 0), from = iso(new Date(today.getTime() - 400 * 864e5)), often = new Set(recurring(all).map((r) => r.merchant)), by = new Map(), out = [];
    for (const t of all) if (t.amount <= -100 && !t.inferred && !t.manual && !['internal', 'income'].includes(groupOf(t.category)) && !often.has(t.merchant)) { if (!by.has(t.merchant)) by.set(t.merchant, []); by.get(t.merchant).push(t); }
    for (const rows of by.values()) {
      const t = rows[rows.length - 1], near = (x, y) => Math.abs(x - y) <= Math.abs(y) * 0.2; if (t.date < from) continue;
      const again = rows.some((x) => { const d = (D(t.date) - D(x.date)) / 864e5; return d >= 340 && d <= 390 && near(x.amount, t.amount); }), word = rows.length <= 2 && /\b(rtmc|natis|licen[cs]e|renewal|annual|yearly|subscription 1 year)\b/i.test(`${t.description} ${t.merchant}`);
      if (!again && !word) continue;
      const month = +t.date.slice(5, 7), amount = Math.round(-t.amount); if (have.some((a) => near(+a.amount, amount) && Math.min(Math.abs(a.month - month), 12 - Math.abs(a.month - month)) <= 1)) continue;
      out.push({name: labelOf(t.merchant), amount, month, date: t.date, why: again ? 'twice' : 'word'});
    }
    return out.sort((a, b) => b.amount - a.amount).slice(0, 3);
  }
  // Your own rules: "if the shop contains X, file it as Y". First matching rule wins; per-shop overrides still win.
  function applyRules(tx, rules, overrides = {}) {
    const rs = (rules || []).filter((r) => r && r.match && r.cat).map((r) => ({m: String(r.match).toLowerCase(), cat: r.cat}));
    if (!rs.length) return tx;
    return tx.map((t) => {
      if (overrides[t.merchant]) return t;
      const hay = `${t.merchant} ${t.label || ''} ${t.description || ''}`.toLowerCase(), r = rs.find((x) => hay.includes(x.m));
      return r && r.cat !== t.category ? {...t, category: r.cat, ruled: true} : t;
    });
  }

  // Every repeating charge in this pay cycle, paid or still to come, in date order.
  function billsCycle(tx, liveOpen, from, today, to) {
    const all = [...tx, ...liveOpen], now = iso(today), out = [];
    for (const r of running(tx, liveOpen)) {
      const hit = all.filter((t) => t.merchant === r.merchant && t.amount < 0 && t.date >= from && t.date <= now).sort((a, b) => a.date.localeCompare(b.date)).pop();
      if (hit) out.push({date: hit.date, label: r.label, amount: Math.round(-hit.amount * 100) / 100, category: r.category, paid: true, merchant: r.merchant});
    }
    for (const b of [...lateBills(tx, liveOpen, today), ...upcoming(tx, now, to, liveOpen)]) if (!out.some((o) => o.merchant === b.merchant && o.date === b.date)) out.push({...b, paid: false});
    out.sort((a, b) => a.date.localeCompare(b.date));
    const owed = out.filter((b) => !b.paid).reduce((a, b) => a + b.amount, 0), paid = out.filter((b) => b.paid).reduce((a, b) => a + b.amount, 0);
    return {items: out, owed: Math.round(owed), paid: Math.round(paid)};
  }

  // Keep one net-worth point per day; thin to one per week after 90 days.
  function logWorth(log, date, value) {
    const l = (log || []).filter((p) => p && p.d !== date).concat([{d: date, v: Math.round(value)}]).sort((a, b) => a.d.localeCompare(b.d));
    const cut = iso(new Date(D(date).getTime() - 90 * 864e5)), seen = new Set();
    return l.filter((p) => { if (p.d >= cut) return true; const wk = Math.floor(D(p.d).getTime() / (7 * 864e5)); if (seen.has(wk)) return false; seen.add(wk); return true; }).slice(-400);
  }

  // Everything you have, day by day: worked backwards from today's total through every payment. Moves between your own
  // pockets change nothing, so unlike a total noted now and then it can't jump. now = today's total.
  function worthLine(all, now, today) {
    const end = iso(today), by = new Map(), ms = new Map();
    for (const t of all) {
      if (t.date > end || groupOf(t.category) === 'internal' || (t.manual && !WALLET)) continue;
      const a = t.full != null ? t.full : t.amount; by.set(t.date, (by.get(t.date) || 0) + a);
      const k = t.date.slice(0, 7), m = ms.get(k) || {month: k, in: 0, out: 0, change: 0}; m.change += a; if (!t.passOn) { if (a > 0 && !t.refund) m.in += a; else m.out -= a; } ms.set(k, m);
    }
    const days = [...by.keys()].sort(); if (!days.length) return {points: [], months: []};
    const pts = [{d: end, v: now}]; let v = now;
    for (let d = D(end), first = D(days[0]).getTime() - 864e5; d.getTime() > first;) { v -= by.get(iso(d)) || 0; d = new Date(d.getTime() - 864e5); pts.push({d: iso(d), v}); }
    const r2 = (x) => Math.round(x * 100) / 100;
    return {points: pts.reverse().map((p) => ({d: p.d, v: r2(p.v)})), months: [...ms.values()].sort((a, b) => (a.month < b.month ? 1 : -1)).map((m) => ({month: m.month, in: r2(m.in), out: r2(m.out), change: r2(m.change)}))};
  }

  // Money health: savings rate, share of pay going to bills, and how many months your savings would carry you.
  function health(tx, plan, cash) {
    const fm = fullMonths(tx).slice(-3), ms = monthsOf(tx.filter((t) => !t.oneoff)).filter((m) => fm.includes(m.month));
    if (!ms.length) return null;
    const inc = ms.reduce((a, m) => a + m.income, 0) / ms.length || +plan.take_home || 0;
    const spent = ms.reduce((a, m) => a + m.bills + m.everyday + m.wants, 0) / ms.length;
    const essential = ms.reduce((a, m) => a + m.bills + m.everyday, 0) / ms.length;
    const bills = ms.reduce((a, m) => a + m.bills, 0) / ms.length;
    const rate = inc ? (inc - spent) / inc : 0, runway = essential ? cash / essential : 0, billShare = inc ? bills / inc : 0;
    // 0 to 100: a third each for saving 20%+, bills under 50% of pay, and 3+ months of essentials put away.
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const score = Math.round(100 * (clamp(rate / 0.2) + clamp((0.8 - billShare) / 0.3) + clamp(runway / 3)) / 3);
    return {income: Math.round(inc), spent: Math.round(spent), essential: Math.round(essential), rate, runway, billShare, score, months: ms.length};
  }

  // Spending so far this cycle, day by day, against an even pace (Everyday + Wants).
  function spendPace(txAll, plan, today) {
    const c = cycle(plan, today), budget = cycleBudget(plan, c), pts = [];
    let cum = 0; const by = new Map();
    for (const t of txAll) if (!t.oneoff && t.date >= c.start && t.date < c.end && ['everyday', 'wants'].includes(groupOf(t.category))) by.set(t.date, (by.get(t.date) || 0) - t.amount);
    const now = iso(today);
    for (let i = 0; i < c.length; i++) { const ds = iso(new Date(D(c.start).getTime() + i * 864e5)); if (ds > now) break; cum += by.get(ds) || 0; pts.push({date: ds, cum: Math.round(cum)}); }
    return {points: pts, budget, length: c.length, start: c.start, end: c.end};
  }

  // Yearly costs (car licence, insurance, Christmas): when each is next due and what to put away a month.
  function trueExpenses(plan, today) {
    const y = today.getUTCFullYear(), m = today.getUTCMonth() + 1;
    const items = (plan.annual || []).filter((a) => a && a.name && +a.amount > 0 && +a.month >= 1 && +a.month <= 12).map((a) => {
      const due = +a.month >= m ? y : y + 1, monthsLeft = (due - y) * 12 + (+a.month - m);
      return {name: a.name, amount: +a.amount, month: +a.month, due: `${due}-${String(a.month).padStart(2, '0')}`, monthsLeft, monthly: Math.ceil(+a.amount / 12)};
    }).sort((a, b) => a.monthsLeft - b.monthsLeft);
    return {items, monthly: items.reduce((s, a) => s + a.monthly, 0), yearly: items.reduce((s, a) => s + a.amount, 0)};
  }

  // "Can I afford this?": what one purchase does to your daily amount, payday balance or goal date.
  function afford(txAll, plan, today, fc, amount, from = 'wants') {
    amount = Math.max(0, +amount || 0);
    const s = safeToSpend(txAll, plan, today), c = s.cycle, floor = plan.floor == null ? 150 : +plan.floor;
    if (from === 'savings') {
      const g = plan.pockets.find((p) => p.key === 'goals'), bal = g ? +g.balance || 0 : 0;
      const before = goalDates(plan, today).find((x) => x.key === 'goals');
      const p2 = clonePlan(plan), g2 = p2.pockets.find((p) => p.key === 'goals'); if (g2) g2.balance = Math.max(0, bal - amount);
      const after = goalDates(p2, today).find((x) => x.key === 'goals');
      return {from, amount, balance: bal, balanceAfter: bal - amount, goal: before ? before.goal || before.name : null, before: before ? before.month : null, after: after ? after.month : null,
        verdict: amount > bal ? 'no' : before && after && before.month !== after.month ? 'tight' : 'yes'};
    }
    let per, perAfter, leftAfter;
    if (c.planStarted || !fc) { per = s.perDay; leftAfter = s.left - amount; perAfter = Math.max(0, Math.floor(leftAfter / Math.max(1, c.days))); }
    else { const free = fc.start - fc.bills.reduce((a, b) => a + b.amount, 0); per = Math.max(0, Math.floor(free / Math.max(1, c.days))); leftAfter = free - amount; perAfter = Math.max(0, Math.floor(leftAfter / Math.max(1, c.days))); }
    const payBefore = fc ? fc.end.bal : null, payAfter = fc ? fc.end.bal - amount : null;
    const verdict = leftAfter < 0 || (payAfter != null && payAfter < 0) ? 'no' : floor && perAfter < floor ? 'tight' : 'yes';
    return {from, amount, days: c.days, per, perAfter, leftAfter: Math.round(leftAfter), payBefore, payAfter, verdict};
  }

  // A month of debit orders (paid or still to come) and payday, day by day.
  function billCalendar(tx, liveOpen, plan, today, offset = 0) {
    const y0 = today.getUTCFullYear(), m0 = today.getUTCMonth() + offset, first = new Date(Date.UTC(y0, m0, 1, 12));
    const y = first.getUTCFullYear(), m = first.getUTCMonth(), n = daysIn(y, m), ym = iso(first).slice(0, 7), all = [...tx, ...liveOpen], now = iso(today);
    const days = Array.from({length: n}, (_, i) => ({date: `${ym}-${String(i + 1).padStart(2, '0')}`, bills: [], payday: false}));
    for (const r of running(tx, liveOpen)) {
      const was = iso(billOn(r, y, m - 1)), mine = all.filter((t) => t.merchant === r.merchant && t.amount < 0 && t.date.startsWith(ym)).sort((a, b) => a.date.localeCompare(b.date));
      // last month's bill, when a Sunday or holiday moved it into this month, then this month's own
      for (const [due, hit] of [...(was.startsWith(ym) ? [[was, mine.find((t) => t.date === was)]] : []), [iso(billOn(r, y, m)), mine.find((t) => t.date !== was)]]) {
      const d = hit ? hit.date : due, day = d.startsWith(ym) && days[+d.slice(8) - 1];
      if (day) day.bills.push({label: r.label, amount: hit ? Math.round(-hit.amount * 100) / 100 : r.monthly, paid: !!hit, late: !hit && d < now});
      }
    }
    if (plan.payday) { const pd = paydayOn(y, m, plan.payday); const day = days[pd.getUTCDate() - 1]; if (day && iso(pd).startsWith(ym)) day.payday = true; }
    const total = days.reduce((a, d) => a + d.bills.reduce((b, x) => b + x.amount, 0), 0);
    return {month: ym, firstDow: first.getUTCDay(), days, total: Math.round(total)};
  }

  /* ---------------- category limits (per pay cycle) ---------------- */
  // Each limit against this pay cycle's spending, with where an even pace would put you by today.
  function limitStatus(txAll, plan, today) {
    const lim = plan.limits || {}, c = cycle(plan, today), keys = Object.keys(lim).filter((k) => +lim[k] > 0);
    if (!keys.length) return [];
    const spent = {}; for (const t of txAll) if (t.date >= c.start && t.date < c.end && !t.oneoff && !t.passOn && keys.includes(t.category)) spent[t.category] = (spent[t.category] || 0) - t.amount;
    const gone = Math.min(1, Math.max(0, (c.length - c.days) / Math.max(1, c.length)));
    return keys.map((cat) => { const limit = +lim[cat], s = Math.max(0, Math.round(spent[cat] || 0)), expected = Math.round(limit * gone);
      return {cat, limit, spent: s, left: limit - s, pct: s / limit, expected, over: s > limit, warn: s <= limit && s >= limit * 0.8, ahead: s > expected + limit * 0.1}; })
      .sort((a, b) => b.pct - a.pct);
  }
  // Cash and other spends you log yourself, as transactions (never touch your Capitec balance).
  function manualTx(entries) {
    return (entries || []).filter((e) => e && e.date && +e.amount).map((e) => ({id: 'c-' + e.id, date: e.date, description: e.what || e.category, merchant: e.what || e.category,
      category: e.category || 'Other', amount: e.dir === 'in' ? Math.abs(+e.amount) : -Math.abs(+e.amount), balance: null, manual: true, via: e.via || 'cash', note: e.note || ''}));
  }
  // What should still be in your wallet: cash drawn since you started logging, minus the cash you logged.
  // "Right now" is the moment you set it: cash logged before that, or drawn that same day, is already in the count.
  function walletBalance(tx, entries, since, opening = 0, sinceAt = 0) {
    let v = +opening || 0;
    for (const t of tx) if (t.date > since && t.category === 'Cash withdrawal' && t.amount < 0) v -= t.amount;
    for (const e of entries || []) if ((e.at && sinceAt ? e.at >= sinceAt : e.date > since) && (e.via || 'cash') === 'cash') v += e.dir === 'in' ? +e.amount : -Math.abs(+e.amount);
    return Math.round(v * 100) / 100;
  }
  // Money owed between you and other people.
  function owedSummary(list, today) {
    const open = (list || []).filter((o) => !o.done), age = (o) => Math.round((today - D(o.date)) / 864e5);
    return {toYou: Math.round(open.filter((o) => o.dir === 'lent').reduce((a, o) => a + +o.amount, 0)), byYou: Math.round(open.filter((o) => o.dir === 'borrowed').reduce((a, o) => a + +o.amount, 0)),
      open: open.map((o) => ({...o, age: age(o)})).sort((a, b) => b.age - a.age), stale: open.filter((o) => o.dir === 'lent' && age(o) >= 30)};
  }

  // One category over the last n months: totals, the usual (average of full months) and this month so far.
  function categoryTrend(tx, cat, today, n = 6) {
    const end = new Date(today), months = [];
    for (let i = n - 1; i >= 0; i--) { const d = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1)); months.push(d.toISOString().slice(0, 7)); }
    const tot = new Map(months.map((m) => [m, 0])), first = tx.reduce((a, t) => (t.date < a ? t.date : a), '9999');
    for (const t of tx) { if (t.category !== cat || t.oneoff || t.passOn) continue; const m = t.date.slice(0, 7); if (tot.has(m)) tot.set(m, tot.get(m) - t.amount); }
    const cur = months[n - 1], rows = months.map((m) => ({month: m, spent: Math.max(0, Math.round(tot.get(m))), partial: m === cur, before: m < first.slice(0, 7)}));
    const full = rows.filter((r) => !r.partial && !r.before).slice(-3), avg = full.length ? Math.round(full.reduce((a, r) => a + r.spent, 0) / full.length) : 0;
    const now = rows[n - 1].spent, dayFrac = end.getUTCDate() / new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
    return {rows, avg, now, pace: avg ? Math.round(now / dayFrac) : 0, max: Math.max(1, ...rows.map((r) => r.spent), avg)};
  }
  // Starter limits from your own history (like Actual's "average" template): the categories that
  // usually get away from you, capped at what you normally spend, rounded to R50.
  function suggestLimits(tx, plan, max = 4) {
    const have = plan.limits || {}, rows = categoryAverages(tx).rows;
    return rows.filter((r) => (r.group === 'wants' || r.group === 'everyday') && r.category !== 'Cash withdrawal' && !(+have[r.category] > 0) && r.avg >= 100)
      .slice(0, max).map((r) => ({cat: r.category, limit: Math.max(50, Math.round(r.avg / 50) * 50), avg: r.avg}));
  }
  // Capitec also alerts you when money moves between your own accounts. Those are pocket moves, never spending:
  // main → pocket, pocket → main, or pocket → pocket (which never touches your main account or its balance).
  // "Payment -R250.00 from Emergency": paid straight out of a savings pocket. Real spending, but your main account and its
  // balance never moved, and "Avail" is that pocket's balance. Also interest or deposits "into Emergency".
  function pocketPay(raw, pockets) {
    const t = String(raw || '').replace(/\s+/g, ' ');
    if (/\btransfer\b\s*R/i.test(t)) return null;
    const m = t.match(/\b(?:from|into)\s+([^;]+?)\s*;\s*(?:Ref|Avail)\b/i); if (!m) return null;
    const n = m[1].replace(/\b(savings?|pocket|plan)\b/gi, ' ').trim(), p = pocketFor(n, pockets) || pocketFor(m[1], pockets);
    return p ? p.key : null;
  }
  function livePocket(t, pockets) {
    const pk = t.raw ? pocketPay(t.raw, pockets) : null;
    if (pk) return {...t, acct: pk, avail: null, pocketAvail: t.avail != null ? {key: pk, value: t.avail, time: t.received || '', date: t.date} : null, ...(pk !== 'wants' ? {oneoff: true} : {})};
    const mv = t.raw ? pocketMove(t.raw, pockets) : null; if (!mv) return t;
    const nm = (k) => (pockets.find((p) => p.key === k) || {}).name || k, v = Math.abs(t.amount);
    if (mv.from === 'main') return {...t, description: `Transfer to ${nm(mv.to)}`, merchant: `TRANSFER TO ${nm(mv.to).toUpperCase()}`, category: 'Pocket transfer', amount: -v};
    // Capitec's "Avail" on these alerts is what is left in the pocket the money came from: an exact balance.
    const pa = t.avail != null ? {key: mv.from, value: t.avail, time: t.received || '', date: t.date} : null;
    if (mv.to === 'main') return {...t, description: `Transfer Received from ${nm(mv.from)}`, merchant: `TRANSFER FROM ${nm(mv.from).toUpperCase()}`, category: 'Pocket transfer', amount: v, avail: null, pocketAvail: pa};
    return {...t, description: `${nm(mv.from)} → ${nm(mv.to)}`, merchant: 'POCKET MOVE', category: 'Pocket transfer', between: [mv.from, mv.to], amount: -v, avail: null, pocketAvail: pa};
  }
  // Money you only passed on: R3,600 comes in as a gift and the same R3,600 goes out to someone else within 3 days.
  // Neither is your income or your spending, so both stay out of your budget (they still show in Activity).
  function passOn(all) {
    const used = new Set(), pair = new Map();
    for (const i of all) {
      if (i.amount < 200 || i.category === 'Salary' || groupOf(i.category) !== 'income' || pair.has(i.id)) continue;
      const o = all.find((x) => x.amount < 0 && !used.has(x.id) && !pair.has(x.id) && Math.abs(x.amount + i.amount) < 0.011 && x.date >= i.date && (D(x.date) - D(i.date)) / 864e5 <= 3 && groupOf(x.category) !== 'internal');
      if (o) { used.add(o.id); pair.set(i.id, o.id); pair.set(o.id, i.id); }
    }
    return pair.size ? all.map((x) => (pair.has(x.id) ? {...x, oneoff: true, passOn: pair.get(x.id)} : x)) : all;
  }
  // Money the alerts never mentioned. Capitec puts your balance ("Avail") on each main-account alert, so between two
  // alerts the balance must move by exactly what happened in between. When it doesn't, the difference is real money that
  // no alert covered: usually bank fees of R1-R3, sometimes a payment whose alert never reached the app.
  // liveTx: after pocket moves are worked out, in the order they arrived. Returns [{before, amount, date, received}].
  function balanceGaps(liveTx, start = null) {
    const xs = liveTx.filter((t) => !t.between && !t.acct && t.received).slice().sort((a, b) => (a.received < b.received ? -1 : 1)), out = [];
    let bal = start, since = null;
    const near = (x, y) => Math.abs(x - y) < 0.5;
    for (let i = 0; i < xs.length; i++) {
      let t = xs[i];
      const n = xs[i + 1];
      // Two alerts that arrived in the wrong order: swapped, both balances line up. That is not missing money.
      if (bal != null && t.avail != null && n && n.avail != null && !near(bal + t.amount, t.avail) && near(bal + n.amount, n.avail) && near(n.avail + t.amount, t.avail)
        && Math.abs(new Date(n.received) - new Date(t.received)) < 36e5) { xs[i] = n; xs[i + 1] = t; t = n; }
      if (bal != null) bal += t.amount;
      if (t.avail != null) {
        if (bal != null && !near(t.avail, bal)) out.push({before: t.id, amount: Math.round((t.avail - bal) * 100) / 100, date: t.date, received: t.received, since, by: {merchant: t.merchant, category: t.category, amount: t.amount}});
        bal = t.avail; since = t.date;
      }
    }
    return out;
  }
  // What a gap is, given the declined attempts, approvals, card holds and promised refunds around it. Returns the entries to show.
  function explainGap(g, liveTx, hints) {
    const base = gapTx(g); if (base.dbl) return [base];
    const when = new Date(g.received).getTime(), recent = (h, days) => { const d = when - new Date(h.received).getTime(); return d > 0 && d <= days * 864e5; };
    const rest = (left) => (Math.abs(left) < 0.01 ? [] : [{...gapTx({...g, by: null, amount: Math.round(left * 100) / 100}), id: base.id + ':rest'}]);
    if (g.amount < 0) {  // declined, then paid on a second try that never sent an alert
      const h = hints.filter((x) => x.kind === 'declined' && recent(x, 4) && -g.amount - x.amount >= -0.01 && -g.amount - x.amount <= 15).pop();
      if (h) return [{...base, date: h.date || base.date, description: 'Paid after it was declined first (no alert for it)', merchant: h.merchant, category: h.category, amount: -h.amount}, ...rest(g.amount + h.amount)];
      return [base];
    }
    const fits = (a) => a - g.amount >= -0.01 && a - g.amount <= 15;  // a small fee may have gone off in the same stretch
    const h = liveTx.slice().reverse().find((t) => t.amount < 0 && /pre[- ]?auth|about to make a purchase/i.test(t.raw || '') && fits(-t.amount) && recent(t, 14));
    if (h) return [{...base, description: h.hold ? 'Hold released' : "Didn't go through", merchant: h.merchant, category: h.category, refund: true, releases: h.id, amount: -h.amount}, ...rest(g.amount + h.amount)];
    const f = hints.filter((x) => x.kind === 'refund' && recent(x, 21) && fits(x.amount)).pop();
    if (f) return [{...base, description: 'Refund', merchant: f.merchant, category: f.category, refund: true, amount: f.amount}, ...rest(g.amount - f.amount)];
    return [base];
  }
  // You said what a payment without an alert was (plan.gaps, by its id): {name, cat, m: the shop's own key, amount: if it
  // explains only part}. It counts there until the statement's own row replaces it; what it doesn't explain stays open.
  function nameGap(x, said) {
    const g = said && said[x.id]; if (!g || !(g.name || g.m) || x.refund || !(x.amount < 0)) return [x];
    const full = -x.amount, part = +g.amount > 0 && +g.amount < full - 0.005 ? +g.amount : full, left = Math.round((full - part) * 100) / 100, m = g.m || merchantOf(String(g.name));
    const mine = {...x, merchant: m, description: 'Named by you (no alert for it)', category: CATEGORIES.includes(g.cat) ? g.cat : x.category, amount: -part, named: true};
    return left ? [mine, {...x, id: x.id + ':left', amount: -left}] : [mine];
  }
  function gapTx(g) {
    // The bank took exactly that payment's amount once more, with no alert: almost always a second charge.
    if (g.by && g.amount < -5 && Math.abs(g.amount - g.by.amount) < 0.011)
      return {id: 'gap:' + g.before, date: g.date, description: 'Second charge, no alert', merchant: g.by.merchant, bankCategory: '', category: g.by.category, amount: g.amount, balance: null,
        live: true, inferred: true, dbl: true, received: new Date(new Date(g.received).getTime() - 1).toISOString(), avail: null, raw: ''};
    const fee = g.amount < 0 && (-g.amount <= 5 || (-g.amount <= 15 && Number.isInteger(g.amount))), bit = g.amount > 0 && g.amount <= 20;
    // Capitec pays interest on the last day of the month, without an alert. It belongs to the month that earned it.
    const mi = g.amount > 0 && g.amount <= 60 && g.since && g.since.slice(0, 7) < g.date.slice(0, 7);
    return {id: 'gap:' + g.before, date: mi ? iso(new Date(D(g.date.slice(0, 7) + '-01').getTime() - 864e5)) : g.date, description: fee ? 'Bank fee (no alert for it)' : mi ? 'Interest, likely (no alert for it)' : bit ? 'Small credit, likely interest' : g.amount < 0 ? 'Money out (no alert for it)' : 'Money in (no alert for it)',
      merchant: fee ? 'capitec fees' : 'no alert', bankCategory: '', category: fee ? 'Bank fees' : g.amount < 0 ? 'Other' : 'Other income', amount: g.amount, balance: null,
      live: true, inferred: true, received: new Date(new Date(g.received).getTime() - 1).toISOString(), avail: null, raw: ''};
  }
  // Everything the app and the server reason with, built the same way in both: your statements with your own fixes,
  // live alerts (pocket moves, misreads held back), cash you logged, and money you only passed on.
  // st: {tx, live, plan, overrides, cash}. It changes nothing it is given.
  // Tax-free savings: SARS counts what you put in from 1 March to end February (R46,000 from March 2026), never growth.
  // Counted from debit orders and transfers into the tax-free pocket that the app can see.
  const TFSA_YEAR = 46000;
  function tfsaUsed(all, plan, today, key = 'allangray') {
    const y = today.getUTCMonth() >= 2 ? today.getUTCFullYear() : today.getUTCFullYear() - 1, from = `${y}-03-01`, to = `${y + 1}-02-29`;
    let used = 0;
    for (const t of all) if (t.date >= from && t.date <= to && t.amount < 0 && (/allan ?gray|tax ?free/i.test(t.description + ' ' + t.merchant) || (t.between && t.between[1] === key))) used -= t.amount;
    for (const m of plan.moves || []) if (m.to === key && (plan.done_moves || []).includes(m.id) && m.date >= from && m.date <= to && !all.some((t) => t.between && t.between[1] === key && t.date === m.date)) used += +m.amount;
    return {used: Math.round(used), limit: TFSA_YEAR, left: Math.max(0, TFSA_YEAR - Math.round(used)), from, ends: `${y + 1}-02-28`};
  }
  // Charged twice: the same shop and the same amount close together, or a monthly bill twice within 20 days.
  // A refund of that amount from the same shop afterwards settles it. 'seen' holds pairs you said were fine.
  const MONTHLY = ['Subscriptions', 'Internet & phone', 'Medical aid', 'Gym', 'Memberships & donations'];
  function doubles(all, today, seen = []) {
    const since = iso(new Date(today.getTime() - 60 * 864e5)), skip = new Set(seen), used = new Set(), out = [];
    const xs = all.filter((t) => t.amount <= -20 && t.date >= since && (!t.inferred || t.dbl) && !t.manual && !t.between && groupOf(t.category) !== 'internal');
    const back = all.filter((t) => t.amount > 0 && t.date >= since);
    for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) {
      const a = xs[i], b = xs[j];
      if (used.has(a.id) || used.has(b.id) || a.merchant !== b.merchant || Math.abs(a.amount - b.amount) > 0.005) continue;
      const days = Math.abs(D(b.date) - D(a.date)) / 864e5, timed = a.received && b.received;
      const close = timed ? Math.abs(new Date(b.received) - new Date(a.received)) <= 15 * 6e4 : days === 0 && -a.amount >= 50;
      const bill = MONTHLY.includes(a.category) && days > 0 && days <= 20;
      if (!close && !bill) continue;
      const key = [a.id, b.id].sort().join('|'), later = a.date > b.date ? a.date : b.date;
      if (skip.has(key) || back.some((r) => r.merchant === a.merchant && Math.abs(r.amount + a.amount) < 0.011 && r.date >= later)) continue;
      // Two subscriptions at the same price (Apple does this) repeat every month: that pattern is normal, not a mistake.
      const first = a.date < b.date ? a.date : b.date, lo = iso(new Date(D(first).getTime() - 50 * 864e5)), hi = iso(new Date(D(first).getTime() - 10 * 864e5));
      const same = (f, t2) => all.filter((t) => t.merchant === a.merchant && Math.abs(t.amount - a.amount) < 0.005 && t.date >= f && t.date <= t2).length >= 2;
      const lo2 = iso(new Date(D(later).getTime() + 10 * 864e5)), hi2 = iso(new Date(D(later).getTime() + 50 * 864e5));
      if (!(timed && close) && (same(lo, hi) || same(lo2, hi2))) continue;
      used.add(a.id); used.add(b.id);
      out.push({key, a, b, amount: -a.amount, merchant: a.merchant, bill, date: later, minutes: timed ? Math.floor(Math.abs(new Date(b.received) - new Date(a.received)) / 6e4) : null});
    }
    return out.sort((x, y) => (x.date < y.date ? 1 : -1));
  }
  /* ---------------- toolbox: watchdog, bills, fees, ask, year, loans, events, weeks ---------------- */
  const HOUR = 36e5, DAYMS = 864e5, dayDiff = (a, b) => Math.round((D(a) - D(b)) / DAYMS), nextDay = (s, n) => iso(new Date(D(s).getTime() + n * DAYMS));
  const isSpend = (t) => t.amount < 0 && !t.passOn && ['bills', 'everyday', 'wants'].includes(groupOf(t.category));

  // Are the phone's alerts still arriving? iPhone automations can stop without saying so. "Quiet too long" is judged
  // against your own rhythm: longer than the longest quiet spell of the last month, and never under two days.
  function feedHealth(live, all, nowMs) {
    const at = (live || []).filter((l) => l.source === 'capitec' || l.raw).map((l) => new Date(l.received).getTime()).filter((x) => x > 0 && x <= nowMs + HOUR).sort((a, b) => a - b);
    if (at.length < 5) return {state: at.length ? 'new' : 'none', last: at.length ? at[at.length - 1] : null, hours: null, limit: null, caught: null};
    const last = at[at.length - 1], recent = at.filter((x) => x >= last - 30 * DAYMS), quiet = recent.slice(1).map((x, i) => x - recent[i]).sort((a, b) => a - b);
    const longest = quiet.length ? quiet[quiet.length - 1] : 0, limit = Math.min(5 * DAYMS, Math.max(2 * DAYMS, longest * 1.25)), hours = Math.floor((nowMs - last) / HOUR);
    // How complete the alerts are: real ones against purchases only your balance gave away (small fees don't count).
    const since = iso(new Date(nowMs - 30 * DAYMS)), seen = all.filter((t) => t.live && !t.inferred && t.date >= since).length, missed = all.filter((t) => t.inferred && t.category !== 'Bank fees' && t.amount <= -15 && t.date >= since).length;
    return {state: nowMs - last > limit ? 'quiet' : 'ok', last, hours, limit: Math.round(limit / HOUR), caught: seen + missed ? seen / (seen + missed) : null, missed, seen};
  }

  // Every repeating charge as something you can act on: what kind it is, what it costs, whether it went up, the last
  // day you can dispute it (60 calendar days, counted from the day after, since 13 April 2026), and whether one you
  // cancelled still went off.
  const DISPUTE_DAYS = 60;
  function billBook(all, plan, today) {
    const now = iso(today), cut = plan.cancelled || {}, ups = new Map(priceRises(all).map((x) => [x.merchant, x]));
    return recurring(all).map((r) => {
      const rows = all.filter((t) => t.merchant === r.merchant && t.amount < 0 && !t.inferred).sort((a, b) => (a.date < b.date ? -1 : 1)), last = rows[rows.length - 1] || {date: r.last, amount: -r.monthly};
      const text = rows.map((t) => (t.description || '') + ' ' + (t.raw || '')).join(' '), debicheck = /debi ?check/i.test(text), debit = debicheck || /debit order/i.test(text);
      const until = debit ? nextDay(last.date, DISPUTE_DAYS) : null, c = cut[r.merchant] || null;
      const after = c ? rows.filter((t) => t.date > nextDay(c, 3)) : [];
      const months = c ? Math.max(0, Math.floor((today - D(c)) / DAYMS / 30.4)) : 0;
      return {...r, kind: debicheck ? 'debicheck' : debit ? 'debit' : 'card', lastDate: last.date, lastAmount: Math.round(-last.amount * 100) / 100, first: rows.length ? rows[0].date : r.last, count: rows.length,
        paidEver: Math.round(sum(rows, (t) => -t.amount)), rise: ups.get(r.merchant) || null, disputeBy: until && until >= now ? until : null, disputeLeft: until && until >= now ? dayDiff(until, now) : null,
        cancelled: c, stillCharged: after.length ? {date: after[after.length - 1].date, amount: Math.round(-after[after.length - 1].amount * 100) / 100} : null, savedSince: c && !after.length ? Math.round(months * r.monthly) : 0};
    });
  }

  // What the bank itself costs you, by kind, over the last 12 months, with what would make each one go away.
  const FEE_KINDS = [['sms', /sms/i, 'SMS notifications', 'Notifications inside the Capitec app are free. Check those are on, then switch SMS off.'],
    ['bounced', /insufficient|returned|unpaid|dishono/i, 'Declined or bounced', 'Keep a small cushion in your main account before debit orders and online payments.'],
    ['cash', /cash|atm|withdraw/i, 'Drawing cash', 'Draw at a supermarket till: it costs less than an ATM.'],
    ['admin', /admin|monthly account/i, 'Monthly account fee', ''], ['card', /card replacement|pin/i, 'Card replacement', 'A virtual card replacement is free.'],
    ['intl', /international|forex|currency/i, 'Foreign payments', ''], ['pay', /payment|payshap|immediate|transfer/i, 'Payments', 'A normal payment costs less than an immediate one.']];
  function feeBook(all, today) {
    const from = nextDay(iso(today), -365), by = new Map(), rows = all.filter((t) => t.category === 'Bank fees' && t.amount < 0 && t.date >= from);
    for (const t of rows) {
      const k = FEE_KINDS.find((x) => x[1].test(t.description || '')) || ['other', null, 'Other small fees', ''], v = by.get(k[0]) || {key: k[0], label: k[2], tip: k[3], total: 0, count: 0};
      v.total -= t.amount; const n = /(\d+) notification/i.exec(t.description || ''); v.count += n ? +n[1] : 1; by.set(k[0], v);
    }
    const first = all.length ? all[0].date : iso(today), span = Math.max(30, Math.min(365, dayDiff(iso(today), first > from ? first : from))), list = [...by.values()].map((v) => ({...v, total: Math.round(v.total * 100) / 100, yearly: Math.round(v.count > 2 ? v.total / span * 365 : v.total)})).sort((a, b) => b.total - a.total);
    const total = sum(list, (x) => x.total);
    return {list, total: Math.round(total), yearly: sum(list, (x) => x.yearly), days: span, avoidable: sum(list.filter((x) => x.key === 'sms' || x.key === 'bounced'), (x) => x.yearly)};
  }

  // Interest you earned this tax year (1 March to end February) against the R23,800 that is tax-free under 65.
  const INTEREST_FREE = 23800;
  function interestYear(all, today) {
    const y = today.getUTCMonth() >= 2 ? today.getUTCFullYear() : today.getUTCFullYear() - 1, from = `${y}-03-01`, to = `${y + 1}-03-01`;
    const rows = all.filter((t) => t.date >= from && t.date < to && t.amount > 0 && !t.passOn && /\binterest\b/i.test((t.description || '') + ' ' + (t.bankCategory || '')));
    return {earned: Math.round(sum(rows, (t) => t.amount) * 100) / 100, limit: INTEREST_FREE, from, to, count: rows.length};
  }

  // Your year: totals, the shops you kept going back to, the biggest day, the days you spent nothing.
  function yearStory(all, year, today) {
    const now = iso(today), rows = all.filter((t) => t.date.startsWith(String(year)) && t.date <= now), out = rows.filter(isSpend), back = rows.filter((t) => t.amount > 0 && !t.passOn && ['bills', 'everyday', 'wants'].includes(groupOf(t.category))); if (out.length < 10) return null;
    const first = all[0].date > `${year}-01-01` ? all[0].date : `${year}-01-01`, last = now < `${year}-12-31` ? now : `${year}-12-31`, days = dayDiff(last, first) + 1;
    const ms = monthsOf(rows), income = sum(ms, (m) => m.income), spent = sum(ms, (m) => m.spent), group = (k) => { const m = new Map(); for (const t of out) { const v = m.get(t[k]) || {total: 0, count: 0, by: {}}; v.total -= t.amount; v.count++; v.by[t.category] = (v.by[t.category] || 0) - t.amount; m.set(t[k], v); } for (const v of m.values()) { v.category = Object.entries(v.by).sort((a, b) => b[1] - a[1])[0][0]; delete v.by; } for (const t of back) if (m.has(t[k])) m.get(t[k]).total -= t.amount; return [...m].map(([key, v]) => ({key, ...v, total: Math.round(v.total)})); };
    const shops = group('merchant').filter((x) => groupOf(x.category) !== 'bills' && !/\btransfer\b/i.test(x.key)).map((x) => ({...x, label: labelOf(x.key)})), cats = group('category').sort((a, b) => b.total - a.total);
    const byDay = new Map(); for (const t of out) if (groupOf(t.category) !== 'bills') byDay.set(t.date, (byDay.get(t.date) || 0) - t.amount);
    const top = [...byDay].sort((a, b) => b[1] - a[1])[0], biggest = out.filter((t) => groupOf(t.category) !== 'bills').sort((a, b) => a.amount - b.amount)[0];
    let run = 0, best = 0, bestEnd = null, free = 0; for (let i = 0; i < days; i++) { const ds = nextDay(first, i); if (byDay.has(ds)) run = 0; else { free++; run++; if (run > best) { best = run; bestEnd = ds; } } }
    const dow = Array(7).fill(0); for (const [ds, v] of byDay) dow[D(ds).getUTCDay()] += v;
    const full = ms.filter((m) => m.month > first.slice(0, 7) && m.month < now.slice(0, 7)), low = full.length ? full.reduce((a, m) => (m.spent < a.spent ? m : a)) : null, high = full.length ? full.reduce((a, m) => (m.spent > a.spent ? m : a)) : null;
    return {year, from: first, to: last, days, partial: first !== `${year}-01-01`, income: Math.round(income), spent: Math.round(spent), kept: Math.round(income - spent), count: out.length, perDay: Math.round(spent / days),
      topShop: shops.slice().sort((a, b) => b.total - a.total)[0] || null, mostVisited: shops.slice().sort((a, b) => b.count - a.count)[0] || null, shops: shops.length, cats: cats.slice(0, 5),
      bigDay: top ? {date: top[0], total: Math.round(top[1])} : null, biggest: biggest ? {label: labelOf(biggest.merchant), amount: Math.round(-biggest.amount), date: biggest.date, id: biggest.id} : null, free, streak: {days: best, end: bestEnd}, weekday: dow.indexOf(Math.max(...dow)), low, high, months: ms};
  }

  // Everything about one shop: how often, how much, your usual, and month by month.
  function shopStory(all, merchant, today) {
    const rows = all.filter((t) => t.merchant === merchant && t.amount < 0 && !t.inferred), back = all.filter((t) => t.merchant === merchant && t.amount > 0); if (!rows.length) return null;
    const amts = rows.map((t) => -t.amount), months = []; for (let i = 5; i >= 0; i--) { const m = iso(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1, 12))).slice(0, 7); months.push({month: m, spent: Math.round(sum(rows.filter((t) => t.date.startsWith(m)), (t) => -t.amount))}); }
    const y = iso(addMonths(today, -12)), dates = rows.map((t) => t.date).sort(), every = rows.length > 2 ? Math.round(dayDiff(dates[dates.length - 1], dates[0]) / (rows.length - 1)) : null;
    return {label: labelOf(merchant), count: rows.length, total: Math.round(sum(amts)), usual: Math.round(median(amts)), max: Math.round(Math.max(...amts)), first: dates[0], last: dates[dates.length - 1], year: Math.round(sum(rows.filter((t) => t.date > y), (t) => -t.amount)), every, back: Math.round(sum(back, (t) => t.amount)), months};
  }

  // A trip, a birthday, Christmas: everything with one tag against the budget you gave it.
  function eventBook(all, plan, today) {
    const set = plan.events || {}, by = new Map(Object.keys(set).map((k) => [k, []]));
    for (const t of all) if (t.tag) { if (!by.has(t.tag)) by.set(t.tag, []); by.get(t.tag).push(t); }
    return [...by].map(([name, rows]) => { const spent = Math.round(sum(rows, (t) => -t.amount)), budget = +(set[name] || {}).budget || 0, ds = rows.map((t) => t.date).sort();
      return {name, spent, budget, left: budget ? budget - spent : null, count: rows.length, from: ds[0] || null, to: ds[ds.length - 1] || null, ended: ds.length ? dayDiff(iso(today), ds[ds.length - 1]) > 45 : false}; })
      .sort((a, b) => ((a.to || '9') < (b.to || '9') ? 1 : -1));
  }

  // A loan: the monthly payment, what it costs in interest, and what paying extra does. Balloon = left to pay at the end.
  function loan(price, deposit, rate, months, balloon = 0, extra = 0) {
    const P = Math.max(0, price - deposit), i = rate / 1200, n = Math.max(1, Math.round(months)), B0 = Math.min(P, Math.max(0, balloon));
    const pay = i ? (P - B0 / Math.pow(1 + i, n)) * i / (1 - Math.pow(1 + i, -n)) : (P - B0) / n;
    const run = (add) => { let bal = P, k = 0, int = 0; while (k < n && bal > 0.005) { const f = bal * i; int += f; bal = bal + f - Math.min(pay + add, bal + f); k++; } return {months: k, interest: int, left: Math.max(0, bal)}; };
    const base = run(0), fast = extra > 0 ? run(extra) : null;
    return {borrow: Math.round(P), pay: Math.round(pay * 100) / 100, interest: Math.round(base.interest), balloon: Math.round(B0), total: Math.round(P + base.interest + deposit), months: n,
      fast: fast ? {months: fast.months, interest: Math.round(fast.interest), saved: Math.round(base.interest - fast.interest), sooner: n - fast.months} : null};
  }
  // Can your own month carry it? Pay minus your real bills, everyday costs and savings plan, minus the new cost.
  function carries(all, plan, monthly) {
    const c = coach(all, plan, all.length ? D(all[all.length - 1].date) : new Date()), pay = +plan.take_home || c.income || 0, fm = fullMonths(all).slice(-3), ms = monthsOf(all.filter((t) => !t.oneoff)).filter((m) => fm.includes(m.month)), av = (k) => (ms.length ? sum(ms, (m) => m[k]) / ms.length : 0);
    const bills = Math.round(av('bills')), everyday = Math.round(av('everyday')), wants = Math.round(av('wants')), saving = sum((plan.pockets || []).filter((p) => p.kind !== 'spend'), (p) => +p.monthly || 0);
    const room = Math.round(pay - bills - everyday - saving), left = Math.round(room - monthly);
    return {pay: Math.round(pay), bills, everyday, wants, saving, room, left, share: pay ? monthly / pay : 0, verdict: !pay ? 'unknown' : left < 0 ? 'no' : left < wants * 0.6 || monthly > pay * 0.25 ? 'tight' : 'yes'};
  }

  // The rest of the pay cycle, week by week: what you can spend and which debit orders fall in it.
  function weekPlan(all, plan, today, bills) {
    const s = safeToSpend(all, plan, today), c = s.cycle, out = []; let d = iso(today);
    while (d < c.end && out.length < 12) {
      const dow = D(d).getUTCDay(), stop = nextDay(d, dow === 0 ? 1 : 8 - dow), end = stop < c.end ? stop : c.end, days = dayDiff(end, d);
      out.push({from: d, to: nextDay(end, -1), days, spend: Math.max(0, Math.round(s.left / Math.max(1, s.days) * days)), bills: (bills || []).filter((b) => b.date >= d && b.date < end)}); d = end;
    }
    return {weeks: out, left: s.left, days: s.days, end: c.end, long: c.length > 33, length: c.length};
  }
  // Tomorrow's daily amount if you spend nothing more today.
  function tomorrow(all, plan, today) {
    const t2 = new Date(today.getTime() + DAYMS), a = safeToSpend(all, plan, today), b = safeToSpend(all, plan, t2);
    return a.cycle.start === b.cycle.start && !a.over && !a.unset && a.cycle.planStarted ? b.perDay : null;
  }

  // Ask in plain words: "groceries last month", "how much at Woolworths this year", "biggest in November",
  // "when did I last go to Checkers". Worked out here on your phone; nothing is sent anywhere.
  const WORDS = {food: ['Groceries', 'Eating out'], takeaways: ['Eating out'], takeaway: ['Eating out'], restaurants: ['Eating out'], restaurant: ['Eating out'], coffee: ['Eating out'], petrol: ['Fuel & transport'], fuel: ['Fuel & transport'], transport: ['Fuel & transport'], uber: null, groceries: ['Groceries'], grocery: ['Groceries'],
    clothes: ['Clothing'], games: ['Games & fun'], gaming: ['Games & fun'], fun: ['Games & fun'], betting: ['Betting'], gambling: ['Betting'], fees: ['Bank fees'], gifts: ['Gifts & people'], subscriptions: ['Subscriptions'], medical: ['Medical aid', 'Health & care'], health: ['Health & care'], cash: ['Cash withdrawal'], internet: ['Internet & phone'], data: ['Internet & phone'], airtime: ['Internet & phone'], online: ['Online shopping'], gym: ['Gym']};
  function askPeriod(q, today, first) {
    const y = today.getUTCFullYear(), m = today.getUTCMonth(), now = iso(today), ym = (yy, mm) => iso(new Date(Date.UTC(yy, mm, 1, 12))), P = (from, to, name) => ({from, to, name});
    let x;
    if ((x = q.match(/\b(this|last) weekend\b/))) { const sat = nextDay(now, 6 - (today.getUTCDay() || 7) - (x[1] === 'last' ? 7 : 0)); return P(sat, nextDay(sat, 2), x[0]); }
    if (/\btoday\b/.test(q)) return P(now, nextDay(now, 1), 'today'); if (/\byesterday\b/.test(q)) return P(nextDay(now, -1), now, 'yesterday');
    if ((x = q.match(/\b(?:last|past)\s+(\d{1,3})\s+(day|week|month)s?\b/))) { const n = +x[1], from = x[2] === 'month' ? iso(addMonths(today, -n)) : nextDay(now, -n * (x[2] === 'week' ? 7 : 1)); return P(from, nextDay(now, 1), `in the last ${n} ${x[2]}${n === 1 ? '' : 's'}`); }
    const mon = nextDay(now, -((today.getUTCDay() + 6) % 7));
    if (/\bthis week\b/.test(q)) return P(mon, nextDay(now, 1), 'this week'); if (/\blast week\b/.test(q)) return P(nextDay(mon, -7), mon, 'last week');
    if (/\bthis month\b/.test(q)) return P(ym(y, m), nextDay(now, 1), 'this month'); if (/\blast month\b/.test(q)) return P(ym(y, m - 1), ym(y, m), 'last month');
    if (/\bthis year\b/.test(q)) return P(`${y}-01-01`, nextDay(now, 1), 'this year'); if (/\blast year\b/.test(q)) return P(`${y - 1}-01-01`, `${y}-01-01`, 'last year');
    for (let i = 0; i < 12; i++) { const full = MONTHS[i].toLowerCase(); if ((x = q.match(new RegExp(`\\b(?:${full}|${full.slice(0, 3)}|${full.slice(0, 4)})\\b(?:\\s+(20\\d\\d))?`))) && !(full === 'may' && !/\b(in|for|during|since) may\b|\bmay 20/.test(q) && q.trim() !== 'may')) { const yy = x[1] ? +x[1] : i > m ? y - 1 : y; return P(ym(yy, i), ym(yy, i + 1), `in ${MONTHS[i]}${yy !== y ? ' ' + yy : ''}`); } }
    if ((x = q.match(/\b(20\d\d)\b/))) return P(`${x[1]}-01-01`, `${+x[1] + 1}-01-01`, `in ${x[1]}`);
    return P(first, nextDay(now, 1), null);
  }
  function ask(text, all, plan, today, more = {}) {
    const q = ' ' + String(text || '').toLowerCase().replace(/[’']/g, '').replace(/[?!.,]/g, ' ').replace(/\s+/g, ' ').trim() + ' ', now = iso(today), $r = (v, d = 0) => (v < 0 ? '-R' : 'R') + Math.abs(v).toLocaleString('en-US', {minimumFractionDigits: d, maximumFractionDigits: d});
    if (!all.length || q.trim().length < 2) return null;
    const first = all[0].date, p = askPeriod(q, today, first), nice = (s) => `${+s.slice(8)} ${MONTHS[+s.slice(5, 7) - 1]}${s.slice(0, 4) !== now.slice(0, 4) ? ' ' + s.slice(0, 4) : ''}`;
    const since = p.name || `since ${nice(first)}`;
    // What it is about: a shop you know, a category, or everything. The longest shop name in the question wins.
    const norm = (s) => ' ' + String(s).toLowerCase().replace(/[’'&()]/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim() + ' ', qn = norm(q), shops = new Map(); let cats = null, about = null, len = 0;
    for (const t of all) if (!shops.has(t.merchant)) shops.set(t.merchant, labelOf(t.merchant));
    const skip = new Set(['the', 'and', 'cape', 'town', 'card', 'purchase', 'payment', 'transfer', 'store', 'shop', 'online', 'last', 'month', 'week', 'year', 'south', 'africa', 'much', 'spent', 'spend', 'main', 'money', 'somerset', 'west', 'mall', 'medical', 'aid', 'internet', ...MONTHS.map((m) => m.toLowerCase())]);
    const hits = new Set(); for (const [m, l] of shops) { const n = norm(l), w = n.trim().split(' ')[0]; let sc = 0; if (n.trim().length > 2 && qn.includes(n)) sc = n.length + 5; else if (w.length > 3 && !skip.has(w) && !(w in WORDS && WORDS[w]) && qn.includes(' ' + w + ' ')) sc = w.length;
      if (!sc) continue; if (sc > len) { len = sc; about = l; } hits.add(m); }
    for (const c of CATEGORIES) if (!['income', 'internal'].includes(groupOf(c)) && c !== 'Other' && qn.includes(norm(c)) && !hits.size) { cats = [c]; about = c; }
    if (!hits.size && !cats) for (const w of qn.trim().split(' ')) if (WORDS[w]) { cats = WORDS[w]; about = cats.length > 1 ? 'food (groceries and eating out)' : cats[0]; break; }
    if (!hits.size && !cats) { const tag = [...new Set(all.map((t) => t.tag).filter(Boolean))].find((g) => qn.includes(norm(g))); if (tag) { about = '#' + tag; hits.add('#' + tag); } }
    // Not a shop, a category, a time or a money word: say so rather than answer something you didn't ask.
    const wd = hits.size ? null : q.match(/\b(weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/), dow = !wd || /\b(this|last) weekend\b/.test(q) ? null : wd[1] === 'weekend' ? [0, 6] : [['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(wd[1])];
    if (!about && !p.name && !dow && !/\b(interest|save[ds]?|saving|kept|keep|left over|spen[dt]|spending|cost|paid|pay|total|biggest|largest|most expensive|highest|average|usual|usually|times|visits|earn|earned|income|salary|money in|received|balance|in my account|do i have|payday|get paid|safe|allowed|can i spend|left to spend|per day|a day|bills?|debit orders?)\b/.test(q)) return null;
    const is = (t) => (hits.size ? hits.has(t.merchant) || hits.has('#' + t.tag) : cats ? cats.includes(t.category) : true) && (!dow || dow.includes(D(t.date).getUTCDay())), inP = (t) => t.date >= p.from && t.date < p.to;
    const out = all.filter((t) => t.amount < 0 && !t.passOn && groupOf(t.category) !== 'internal' && is(t) && inP(t)), back = sum(all.filter((t) => t.amount > 0 && !t.passOn && ['bills', 'everyday', 'wants'].includes(groupOf(t.category)) && is(t) && inP(t)), (t) => t.amount), tot = Math.max(0, sum(out, (t) => -t.amount) - back), list = out.slice().sort((a, b) => (a.date < b.date ? 1 : -1)), where = about ? ` on ${about}` : '';
    const ans = (title, note, rows = list) => ({title, note, rows: rows.slice(0, 8).map((t) => t.id), count: rows.length, about, from: p.from, to: p.to, merchant: hits.size === 1 ? [...hits][0] : null});
    if (!about && /\b(balance|in my account|do i have)\b/.test(q) && more.balance != null) return ans(`${$r(more.balance, 2)} in your main account`, more.saved ? `Plus ${$r(more.saved)} in your pockets.` : '', []);
    if (/\binterest\b/.test(q)) { const it = all.filter((t) => t.amount > 0 && !t.passOn && /\binterest\b/i.test((t.description || '') + ' ' + (t.bankCategory || '')) && inP(t)); return ans(`${$r(sum(it, (t) => t.amount), 2)} of interest`, `${it.length} payment${it.length === 1 ? '' : 's'} ${since}, in your main account.`, it.slice().reverse()); }
    if (!about && !dow && /\b(save[ds]?|saving|kept|keep|left over)\b/.test(q)) {
      if (!p.name && more.saved != null) return ans(`${$r(more.saved)} in your pockets`, '', []);
      const ic = sum(all.filter((t) => t.amount > 0 && !t.passOn && groupOf(t.category) === 'income' && inP(t)), (t) => t.amount), k = ic - tot; return ans(k >= 0 ? `${$r(k)} kept` : `${$r(-k)} more went out than came in`, `${$r(ic)} came in and ${$r(tot)} went out ${since}.`, []); }
    if (!about && /\b(payday|get paid|next salary)\b/.test(q)) { const c = cycle(plan, today); return ans(`${c.days === 1 ? '1 day' : c.days + ' days'} to payday`, `It falls on ${nice(c.end)}.`, []); }
    if (!about && /\b(safe|allowed|can i spend|left to spend|per day|a day)\b/.test(q) && !/average|usual/.test(q)) { const s = safeToSpend(all, plan, today); return ans(s.over ? `${$r(-s.left)} over budget` : `${$r(s.perDay)} a day is safe`, s.over ? `Payday on ${nice(s.cycle.end)} starts a fresh cycle.` : `${$r(s.left)} left for everyday and wants until payday on ${nice(s.cycle.end)}.`, []); }
    if (!about && /\b(bills?|debit orders?|repeat)/.test(q) && /\b(next|coming|due|upcoming|still)\b/.test(q)) { const b = upcoming(all.filter((t) => !t.live), now, cycle(plan, today).end, all.filter((t) => t.live)); return ans(b.length ? `${$r(sum(b, (x) => x.amount))} of bills before payday` : 'No more bills before payday', b.slice(0, 5).map((x) => `${x.label} ${$r(x.amount)} on ${nice(x.date)}`).join(', '), []); }
    if (/\b(earn|earned|income|salary|money in|come in|came in|received)\b/.test(q) && !about) { const inc = all.filter((t) => t.amount > 0 && !t.passOn && groupOf(t.category) === 'income' && (!/salary/.test(q) || t.category === 'Salary') && inP(t)); return ans(`${$r(sum(inc, (t) => t.amount))} came in`, `${inc.length} payment${inc.length === 1 ? '' : 's'} ${since}.`, inc.slice().reverse()); }
    if (/\b(when|last time)\b/.test(q) && about) { const l = all.filter((t) => t.amount < 0 && is(t)).sort((a, b) => (a.date < b.date ? 1 : -1)); if (!l.length) return ans(`Nothing at ${about} yet`, '', []); const n = dayDiff(now, l[0].date); return ans(`${n === 0 ? 'Today' : n === 1 ? 'Yesterday' : n + ' days ago'}`, `Your last ${about} payment was ${$r(-l[0].amount, 2)} on ${nice(l[0].date)}.`, l); }
    if (!out.length) return ans(`Nothing${where} ${since}`, about ? '' : 'Try a shop, a category or a month.', []);
    if (/\b(biggest|largest|most expensive|highest)\b/.test(q)) { const b = out.slice().sort((x, y) => x.amount - y.amount); return ans(`${$r(-b[0].amount, 2)} at ${labelOf(b[0].merchant)}`, `The biggest${where} ${since}, on ${nice(b[0].date)}.`, b); }
    if (/\b(how many|how often|times|visits)\b/.test(q)) return ans(`${out.length} time${out.length === 1 ? '' : 's'}`, `${$r(tot)}${where} ${since}, about ${$r(tot / out.length)} each time.`);
    if (/\b(average|usually|usual|typical|normally)\b/.test(q)) { const days = Math.max(1, dayDiff(p.to, p.from < first ? first : p.from)), mo = tot / (days / 30.4); return days < 45 ? ans(`${$r(tot / out.length)} each time`, `${out.length} payments${where} ${since}.`) : ans(`${$r(mo)} a month`, `${$r(tot)}${where} ${since}.`); }
    // The plain question gets a yardstick: the same stretch just before it.
    let note = `${out.length} payment${out.length === 1 ? '' : 's'} ${since}${back > 0.005 ? `, less ${$r(back)} refunded` : ''}.`;
    if (p.name) { const n = dayDiff(p.to, p.from), f2 = nextDay(p.from, -n); if (f2 >= first) { const was = sum(all.filter((t) => !t.passOn && !['internal', 'income'].includes(groupOf(t.category)) && is(t) && t.date >= f2 && t.date < p.from), (t) => -t.amount); if (was > 0) { const pc = Math.round((tot - was) / was * 100); note += ` ${pc === 0 ? 'The same as' : Math.abs(pc) + '% ' + (pc > 0 ? 'more' : 'less') + ' than'} the ${n === 1 ? 'day' : n + ' days'} before that (${$r(was)}).`; } } }
    return ans(`${$r(tot, tot < 1000 ? 2 : 0)}${where}`, note);
  }
  function view(st, today) {
    NOW = iso(today);
    const plan = st.plan || DEFAULT_PLAN, mine = st.overrides || {}, same = sameShops([...(st.tx || []), ...liveToTx(st.live || [])].map((x) => x.merchant), mine, plan), ov = {...mine}, sp = plan.splits || {}, oo = plan.oneoff || {}, tg = plan.tags || {}, rules = plan.rules || [];
    for (const [m, one] of same) if (ov[one]) ov[m] = ov[one];
    const shop = (x) => (same.has(x.merchant) ? {...x, merchant: same.get(x.merchant)} : x);
    const mark = (x) => (oo[x.id] || tg[x.id] ? {...x, ...(oo[x.id] ? {oneoff: true} : {}), ...(tg[x.id] ? {tag: tg[x.id]} : {})} : x);
    const hints = (st.live || []).map((l) => ({kind: alertKind(l.raw), received: l.received, date: String(l.date || '').slice(0, 10), ...(alertFacts(l.raw) || {})})).filter((h) => h.amount && (h.kind === 'declined' || h.kind === 'refund'))
      .map((h) => ({...h, category: categorise(h.merchant, '', -h.amount, ov)})).map(shop).sort((a, b) => (a.received < b.received ? -1 : 1))
      .filter((h, i, xs) => !xs.slice(0, i).some((x) => x.kind === h.kind && x.amount === h.amount && x.merchant === h.merchant && new Date(h.received) - new Date(x.received) < 12e4));  // the same alert sent twice
    const tx = refunds(nameRefunds(applyRules((st.tx || []).map((x) => (ov[x.merchant] ? {...x, category: ov[x.merchant]} : x)).map(shop), rules, ov), hints)).map(mark).map((x) => (sp[x.id] != null && x.amount < 0 ? {...x, full: x.amount, amount: -sp[x.id], split: true} : x));
    const fx = plan.fix || {}, fixAmt = (x) => (fx[x.id] != null ? {...x, amount: Math.sign(x.amount) * fx[x.id], fixed: true} : x);
    let liveTx = flagSuspect(applyRules(liveToTx(st.live || [], ov, tx, plan.employer).map(shop), rules, ov).map(mark).map((x) => livePocket(x, plan.pockets || [])).map(fixAmt), tx);
    const pid = pocketFlows([...tx, ...liveTx], plan.pockets || [], today).ids, pmv = (x) => (pid.has(x.id) && x.category !== 'Pocket transfer' ? {...x, category: 'Pocket transfer', pocket: pid.get(x.id)} : pid.has(x.id) ? {...x, pocket: pid.get(x.id)} : x);
    for (let i = 0; i < tx.length; i++) tx[i] = pmv(tx[i]);
    liveTx = liveTx.map(pmv);
    // Fill what the alerts missed (fees, a lost alert), only after the last statement: statements already hold everything.
    const lastStmt = tx.length ? tx[tx.length - 1].date : '';
    liveTx = nameRefunds(liveTx, hints, tx);
    // Only alerts from after the statement form the chain (it already holds the rest), starting from the balance it ends on
    // plus what is still on its way. Alerts that began more than a week later can't be joined up like that.
    const op = tx.length ? reconcile(tx, liveTx).open.filter((t) => !t.between && !t.acct) : liveTx, after = op.filter((t) => t.date > lastStmt), end = endBalance(tx), first = after.find((t) => t.avail != null);
    const seed = end && end.date === lastStmt && first && (D(first.date) - D(lastStmt)) / 864e5 <= 7 ? end.balance + op.filter((t) => t.date <= lastStmt && !t.suspect).reduce((a, t) => a + t.amount, 0) : null;
    const gaps = balanceGaps(after, seed), gapIds = new Map(gaps.map((g) => [g.before, explainGap(g, liveTx, hints)]));
    if (gapIds.size) liveTx = liveTx.flatMap((t) => (gapIds.has(t.id) ? [...gapIds.get(t.id).flatMap((x) => nameGap(x, plan.gaps)).map(mark), t] : [t]));
    const rc = reconcile(tx, liveTx), manual = manualTx(st.cash).map(mark);
    const all = passOn(refunds(allTx(tx, [...rc.open.filter((x) => !x.suspect), ...manual])));
    // Refunds a shop has promised that haven't landed yet (three weeks at most).
    const from = iso(new Date(today.getTime() - 21 * 864e5));
    const refundsDue = hints.filter((h) => h.kind === 'refund' && h.date >= from && !all.some((t) => t.amount > 0 && t.date >= h.date && Math.abs(t.amount - h.amount) < 0.011 && (t.refund || t.merchant === h.merchant)));
    return {tx, liveTx, rc, manual, all, gaps, refundsDue, pay: salaryLanded(all, plan, today), suspects: rc.open.filter((x) => x.suspect)};
  }
  const api = {addMonths, lateBills, worthLine, merge3, yearlyIdeas, carryOver, sameShops, netBy, feedHealth, billBook, DISPUTE_DAYS, feeBook, interestYear, INTEREST_FREE, yearStory, shopStory, eventBook, loan, carries, weekPlan, tomorrow, ask, movedIn, tickMoves, alertKind, alertFacts, covered, salaryLanded, view, doubles, tfsaUsed, TFSA_YEAR, livePocket, passOn, balanceGaps, endBalance, flagSuspect, pocketMove, coach, pocketFlows, pocketBalance, pocketStatement, transferTarget, categoryTrend, suggestLimits, limitStatus, manualTx, walletBalance, owedSummary, setCashWallet, afford, billCalendar, setNames, health, spendPace, trueExpenses, applyRules, billsCycle, logWorth, monthReview, whatIf, refunds, priceRises, samePointBefore, holidays, workday, liveAlerts, topShops, pdfToText, parseText, amountOf, readNotification, merchantOf, labelOf, categorise, groupOf, GROUPS, CATEGORIES, DEFAULT_PLAN, SAMPLE_PLAN, clonePlan,
    nextPayday, project, checklist, monthsOf, fullMonths, categoryAverages, recurring, funSpend, budgetStatus, nudges,
    toTransactions, merge, monthName, MONTHS, iso, D,
    cycle, liveToTx, reconcile, allTx, spentBetween, upcoming, stretch, safeToSpend, forecast, newCharges, goalDates, weekSummary, paydayOn, billOn};
  if (typeof module === 'object' && module.exports) module.exports = api; else root.Baobab = api;
})(typeof window !== 'undefined' ? window : globalThis);
