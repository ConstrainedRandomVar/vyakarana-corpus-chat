/*!
 * sanskrit-search — orthography-, space- & sandhi-tolerant matching for Devanāgarī text.
 *
 * Zero dependencies. DOM-free. Loadable as a classic <script src> (works from file://)
 * AND via Node `require` (UMD-lite). The consuming page keeps its own UI/index/filters;
 * this module owns normalization, sandhi query-expansion, matching, and highlighting.
 *
 * PHILOSOPHY: high RECALL for search, not linguistic generation. Rules deliberately
 * over-generate candidate surface forms; documented approximations are acceptable.
 *
 * RULE CATALOG (see functions for detail):
 *   normalize / normMap  — ONE shared core `_norm`:
 *       · NFC · drop ZWJ/ZWNJ/avagraha · candrabindu ँ → anusvāra
 *       · varga-nasal (ङञणनम) + halant + consonant → anusvāra  (idempotent; nested clusters; also across a word-boundary space, so अदेङ् गुणः ≡ अदेंगुणः)
 *       · word-final म् → anusvāra
 *       · daṇḍa ।॥ → space · drop non-Devanāgarī · collapse/trim spaces
 *   stripSandhi   — strip trailing visarga/anusvāra/candrabindu/halant → stem
 *   matraLead     — vowel-initial word absorbed onto a preceding consonant as a mātrā (left edge)
 *   vowelSandhi   — yaṇ · guṇa/vṛddhi/savarṇa · pūrvarūpa (e/o+a) · ayādi/āvādi (e/o/ai/au + non-a)
 *   sandhiJoin    — halant+V→mātrā · dental त्/द्+C external sandhi (ścutva/ṣṭutva/voicing) ·
 *                   word-final -ṃ(=-m)+V→m+mātrā · visarga (o/ā, sibilants, retained, hiatus)
 *   expandQuery/matches/snippet — per-mode candidate build, boolean match, highlighted snippet
 *
 * KNOWN, DELIBERATE LIMITATIONS (locked by tests, do NOT "fix" without discussion):
 *   · visarga before ś/ṣ/s is RETAINED (रामः शेते), not assimilated — matches corpus orthography.
 *   · consonant-final external sandhi covers dental त्/द्, word-final न्, and क्/ट्/प्; word-final ङ्/ण् get no न्-style sibilant insertion (narrow: before c/t/ṭ they abut; doubling before vowels IS done).
 *   · ayādi (e/o + non-a vowel) uses the elided a+V form only (corpus uses it ~50:1); āvādi (ai/au) is full (semivowel + elided).
 */
(function (global, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  global.SanskritSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---- shared tables ----
  var isCons = function (c) { return c >= 'क' && c <= 'ह'; };
  // independent vowel -> its mātrā (WITH अ -> '' , for external vowel sandhi)
  var IM = { 'अ': '', 'आ': 'ा', 'इ': 'ि', 'ई': 'ी', 'उ': 'ु', 'ऊ': 'ू', 'ऋ': 'ृ', 'ए': 'े', 'ऐ': 'ै', 'ओ': 'ो', 'औ': 'ौ' };
  // independent vowel -> mātrā, WITHOUT अ (leading-अ is too noisy on its own; see matraLead)
  var IMATRA = { 'आ': 'ा', 'इ': 'ि', 'ई': 'ी', 'उ': 'ु', 'ऊ': 'ू', 'ऋ': 'ृ', 'ॠ': 'ॄ', 'ऌ': 'ॢ', 'ए': 'े', 'ऐ': 'ै', 'ओ': 'ो', 'औ': 'ौ' };
  var NAS = 'ङञणनम';
  var SKIP = function (c) { return c === '‌' || c === '‍' || c === 'ऽ'; }; // ZWNJ, ZWJ, avagraha
  // right-edge consonant/vowel mutation tables — shared by the multi-word lastVars build AND
  // rightEdgeVariants (single-word LEFT×RIGHT composition, v1.3.2), so both stay in lockstep.
  var YAN = { 'ि': '्य', 'ी': '्य', 'ु': '्व', 'ू': '्व', 'ृ': '्र', 'ॄ': '्र' };           // yaṇ: i/u/ṛ → semivowel
  var JAS = { 'क': 'ग', 'ख': 'ग', 'च': 'ज', 'छ': 'ज', 'ट': 'ड', 'ठ': 'ड', 'त': 'द', 'थ': 'द', 'प': 'ब', 'फ': 'ब' }; // jaśtva: stop voices before a vowel (was missing aspirates ख/छ/ठ/थ/फ — sandhiJoin's own inline jas map already had them, e.g. sanAth+asti→sanad-asti)
  var STOPC = { 'क': 1, 'ट': 1, 'प': 1 };                                                   // stops that go to homorganic nasal before a nasal — त्/च् do NOT belong here (त्/द्+nasal doubles via a separate rule, च्+nasal does nothing at all); their prior inclusion predicted a bogus अनुस्वार (सत्→'सं') that matched ~53% false positives on real "sat" wide-tier searches
  var SVDL = { 'ि': 'ी', 'ु': 'ू', 'ृ': 'ॄ' };                                              // savarṇa-dīrgha: short ik vowel lengthens before its own kind
  var M1 = '\u0001', M2 = '\u0002'; // highlight sentinels (consumer replaces with <mark>/</mark>)

  // ---- vowel-safe substring search (2026-10-17, search-perf audit #1). V8's two-byte indexOf pre-scans for the larger byte of the
  // pattern's FIRST char. Devanāgarī's high byte is 0x09, so a pattern starting with U+0900–U+0909 (ँ ं ः ऄ अ आ इ ई उ) pre-scans on
  // 0x09 = every char → ~10× slower (whole corpus: includes('उपाधि') 119 ms vs includes('ुपाधि') 8 ms). IDX searches from the first
  // char whose low byte is larger and checks the skipped prefix with startsWith — EXACTLY h.indexOf(p, from), first occurrence.
  function fastK(p) { for (var k = 0; k < p.length; k++) { var c = p.charCodeAt(k); if ((c & 0xff) > (c >> 8)) return k; } return 0; }
  function IDX(h, p, from) {
    from = from || 0; var k = fastK(p); if (!k) return h.indexOf(p, from);
    var tail = p.slice(k), pre = p.slice(0, k), i = h.indexOf(tail, from + k);
    while (i >= 0) { if (h.startsWith(pre, i - k)) return i - k; i = h.indexOf(tail, i + 1); }
    return -1;
  }
  function HAS(h, p) { return IDX(h, p, 0) >= 0; }

  // ---- ONE normalization core → both normalize() and normMap() (A1/A2/A5) ----
  // Returns {n, map}: n = normalized string; map[k] = index in the ORIGINAL string of n[k]
  // (map[n.length] = str.length sentinel), for index-mapped highlighting.
  function _norm(str) {
    str = str.normalize('NFC');
    // `sp` = the last char appended is a space. (Was `n.charAt(n.length - 1)` on the string being built with += — V8 keeps it as a
    // rope, so that read walked the rope: quadratic on long blocks; the two 148k-char Bhāṣyārka blocks took 237 ms each. 2026-10-17.)
    var n = '', map = [], sp = false;
    // next index >= k whose char is not skippable (lets nasal lookahead see past ZWJ/ZWNJ) (A2)
    var peek = function (k) { while (k < str.length && SKIP(str[k])) k++; return k; };
    // like peek but also skips whitespace — so a word-final nasal+halant collapses to anusvāra even
    // across a space (अदेङ् गुणः ≡ अदेंगुणः), keeping the space-dropped index consistent with sandhi'd queries.
    var peekC = function (k) { while (k < str.length && (SKIP(str[k]) || /\s/.test(str[k]))) k++; return k; };
    for (var i = 0; i < str.length; i++) {
      var c = str[i];
      if (SKIP(c)) continue;
      if (c === 'ँ') { n += 'ं'; map.push(i); sp = false; continue; }        // candrabindu → anusvāra
      if (NAS.indexOf(c) >= 0) {                                             // varga-nasal + halant + consonant
        var h = peek(i + 1);
        if (str[h] === '्') {
          var cc = peekC(h + 1);
          if (isCons(str[cc])) { n += 'ं'; map.push(i); sp = false; i = h; continue; }   // → anusvāra; consume through halant (A1: left-to-right handles nested clusters; peekC also skips a word-boundary space)
        }
      }
      if (c === 'म') {                                                       // word-final म् (or म् + non-consonant) → anusvāra
        var mh = peek(i + 1);
        if (str[mh] === '्') { n += 'ं'; map.push(i); sp = false; i = mh; continue; }
      }
      if (c === '।' || c === '॥' || /\s/.test(c)) {                          // daṇḍa / whitespace → single space
        if (n && !sp) { n += ' '; map.push(i); sp = true; }
        continue;
      }
      if (c < 'ऀ' || c > 'ॿ') continue;                                     // drop non-Devanāgarī
      n += c; map.push(i); sp = false;
    }
    while (n.charAt(n.length - 1) === ' ') { n = n.slice(0, -1); map.pop(); } // A5: trim trailing space so normMap(x).n === normalize(x)
    map.push(str.length);
    return { n: n, map: map };
  }
  function normalize(s, drop) { var n = _norm(s).n; return drop ? n.replace(/ /g, '') : n; }
  function normMap(str) { return _norm(str); }

  // strip trailing sandhi-mutable chars: visarga, anusvāra, candrabindu, halant
  function stripSandhi(w) { return w.replace(/[ःंँ्]+$/, ''); }

  // a word beginning with an independent vowel can fuse onto a PRECEDING consonant as a mātrā
  // (phalam + upakṣīṇaṃ -> phalamupakṣīṇaṃ; initial उ → ु on म). Boundary-safe: a mātrā only
  // occurs right after a consonant. Excludes leading अ (see leadA in expandQuery).
  function matraLead(w) { return w && IMATRA[w[0]] !== undefined ? IMATRA[w[0]] + w.slice(1) : null; }

  // extend a highlight END over trailing Devanāgarī dependent signs (mātrās, virāma,
  // anusvāra, visarga, candrabindu, nukta, accents) so a stem match (which strips a
  // trailing ्/ं/ः) or an inflected match doesn't leave a dangling sign / half-akṣara
  // outside the highlight (पूर्वमर्षत → also covers the final ्).
  function extendEnd(surface, end, expectedNasal) {
    while (end < surface.length) {
      var o = surface.charCodeAt(end);
      if ((o >= 0x0900 && o <= 0x0903) || o === 0x093C || (o >= 0x093E && o <= 0x094D) || (o >= 0x0951 && o <= 0x0957) || (o >= 0x0962 && o <= 0x0963)) { end++; continue; }
      // word-final varga-nasal + virāma (म्/न्/ङ्…): normalization folds word-final म् to anusvāra,
      // which stripSandhi removes — pull it back so the highlight covers अस्त्रियाम्, not just अस्त्रिया.
      if (NAS.indexOf(surface[end]) >= 0 && surface[end + 1] === '्' && !(end + 2 < surface.length && isCons(surface[end + 2]))) { end += 2; continue; }
      // word-final म्+vowel → BARE म (lastMBare: the halant is gone entirely, absorbed into a
      // following vowel's mātra — e.g. उपनिषदम्+अधीमहे → उपनिषदमधीमहे) leaves no visible trace at
      // all that this म was ever the query's own ending, so a stem-match ("उपनिषद") naturally stops
      // one character short and the highlight silently drops the म् the user searched for. A bare
      // nasal is ambiguous on its own (it could just as well start an unrelated following word), so
      // only extend past it when the QUERY's own last word is known to end in exactly this nasal
      // (passed in as expectedNasal by the caller, which has that context) — found 2026-07-29, Ka
      // Up. intro bhāṣya, "upaniShadam" matching उपनिषदमधीमहे.
      if (expectedNasal && surface[end] === expectedNasal) { end++; continue; }
      break;
    }
    return end;
  }

  // mirror of extendEnd: pull a highlight START backward over a LEADING dependent sign (mātrā,
  // virāma, anusvāra, visarga, candrabindu, nukta, accent) so a leading-vowel-fused match
  // (matraLead: the word's own vowel is written as a mātrā on the PRECEDING word's final consonant,
  // e.g. tam+itthaMbhUtam → तमित्थंभूतं, the इ is the ि on म) doesn't start mid-akṣara — a bare
  // combining mark with no base consonant of its own renders as a dangling diacritic.
  function extendStart(surface, start) {
    while (start > 0) {
      var o = surface.charCodeAt(start);
      if ((o >= 0x0900 && o <= 0x0903) || o === 0x093C || (o >= 0x093E && o <= 0x094D) || (o >= 0x0951 && o <= 0x0957) || (o >= 0x0962 && o <= 0x0963)) { start--; continue; }
      break;
    }
    return start;
  }

  // a word-final varga-nasal (न्/ङ्/ण्) doubles before a vowel and then normalizes to
  // anusvāra (kurvan + eva → kurvann → कुर्वंन), so a bare query ending in such a nasal
  // must ALSO try the anusvāra form to find its own word when it is sandhi'd in text.
  // Length-gated (base ≥ 4) so short words (सन् → सं) don't flood the index.
  function nasalAnusvara(w, wide) {
    return (/[नङण]्$/.test(w) && (wide || w.length - 2 >= 4)) ? w.slice(0, -2) + 'ं' : '';
  }

  // Single-word LEFT×RIGHT composition (v1.3.2). A single-word query's left-edge candidate
  // (leftCombos' sh→chh/guṇa-vṛddhi lead, or mls/mlsA/mlsBare/mlsE) is ITSELF the whole query
  // word — so it also has its OWN right edge, fusable onto a second unknown (FOLLOWING) word,
  // exactly like the multi-word branch crosses joinMask × lastVars. Without this, only the
  // multi-word 2-word phrasing finds such a fusion; its 1-word reduction misses (the confirmed
  // gaps: upAdhi, udyat, sharman, shishuH, adri, indu — see EDGE-SANDHI-PLAN.md §NEXT).
  // Mirrors lastVars' member rules — yaṇ, savarṇa-dīrgha, jaśtva, a-class core strip (lastCore),
  // nasal→anusvāra (nasalAnusvara, which also covers न्/ङ्/ण्-doubling-before-vowel: that
  // doubles then normalize()'s generic nasal+halant+consonant rule folds it to anusvāra), stop→
  // nasal, त-final ścutva/ṣṭutva/latva, and bare-म (word-final म्+vowel) — applied to `form`'s
  // own tail. All wide-only (dashed): each variant is a neighbor-fusion.
  function rightEdgeVariants(form, wide) {
    if (!form) return [];
    var out = [], last = form.slice(-1), pen = form.slice(-2, -1);
    if (YAN[last]) out.push(form.slice(0, -1) + YAN[last]);                    // yaṇ (i/u/ṛ → semivowel)
    if (SVDL[last]) out.push(form.slice(0, -1) + SVDL[last]);                  // savarṇa-dīrgha
    if (last === '्' && JAS[pen]) out.push(form.slice(0, -2) + JAS[pen]);      // jaśtva
    var core = form.replace(/[ःंँ्]+$/, '').replace(/ा$/, '');
    if (core !== form) out.push(core);                                        // a-class core strip (lastCore)
    var na = nasalAnusvara(form, wide);
    if (na) out.push(na);                                                     // nasal→anusvāra (incl. doubling fold)
    if (last === '्' && STOPC[pen]) out.push(form.slice(0, -2) + 'ं');         // stop→nasal
    if (form.slice(-2) === 'त्' || form.slice(-2) === 'द्') {
      var tb = form.slice(0, -2);
      out.push(tb + 'च', tb + 'ज', tb + 'ट', tb + 'ड', tb + 'ल');             // त्/द्-ścutva/ṣṭutva/latva (sandhiJoin treats them identically; was त्-only)
    }
    if (last === 'ं') out.push(form.slice(0, -1) + 'म');                      // bare-म (word-final म्+vowel)
    return out;
  }

  // external VOWEL sandhi: a (vowel/consonant-final) + b (vowel-initial)
  function vowelSandhi(a, b, elideAv) {
    if (!a) return b; if (!b) return a;
    if (!(b[0] in IM)) return a + b;                                         // b must start with independent vowel
    var mc = { 'ा': 'a', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u', 'ृ': 'R', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au' };
    var ic = { 'अ': 'a', 'आ': 'a', 'इ': 'i', 'ई': 'i', 'उ': 'u', 'ऊ': 'u', 'ऋ': 'R', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au' };
    var lc = a[a.length - 1], vc, base;
    if (mc[lc] !== undefined) { vc = mc[lc]; base = a.slice(0, -1); }
    else if (isCons(lc)) { vc = 'a'; base = a; }
    else if (ic[lc] !== undefined) { vc = ic[lc]; base = a.slice(0, -1); }
    else return a + b;                                                       // ends in halant/other → no vowel sandhi
    var bRest = b.slice(1), semi = { i: 'य', u: 'व', R: 'र' }, longm = { i: 'ी', u: 'ू', R: 'ॄ' };
    if (semi[vc]) {                                                          // i/u/ṛ (ik) final
      if (ic[b[0]] === vc) return base + longm[vc] + bRest;                  // savarṇa-dīrgha: i+i→ī, u+u→ū, ṛ+ṛ→ṝ (like vowels lengthen)
      var bc = base && isCons(base[base.length - 1]);
      return base + (bc ? '्' : '') + semi[vc] + IM[b[0]] + bRest;           // yaṇ: i/u/ṛ → y/v/r before a DISSIMILAR vowel
    }
    if (vc === 'a') {
      if (ic[b[0]] === 'R') return base + 'र्' + bRest;                     // guṇa a/ā+ṛ→ar (अर् cluster, not a single mātrā): महा+ऋषि→महर्षि, परम+ऋषि→परमर्षि
      var m = { a: 'ा', i: 'े', u: 'ो', e: 'ै', ai: 'ै', o: 'ौ', au: 'ौ' }[ic[b[0]]]; return base + m + bRest;
    } // guṇa/vṛddhi/savarṇa
    if ((vc === 'e' || vc === 'o') && b[0] === 'अ') return a + bRest;        // pūrvarūpa (eṅ only): e/o + short a → e/o' (a elided, avagraha)
    if (vc === 'e' || vc === 'o') return base + b;                          // ayādi: e/o + V(non-a) → a + V (te iti → ta iti); corpus uses this elided form, so kept as sole form
    if (vc === 'ai' || vc === 'au') return elideAv ? base + 'ा' + b : base + 'ा' + (vc === 'ai' ? 'य' : 'व') + IM[b[0]] + bRest; // āvādi: ai/au + V → āy/āv + V (semivowel: dvau imau → द्वाविमौ) or, when elideAv, ā + V (elided: tau iti → ता इति) — both occur in corpus
    return a + b;
  }

  // external sandhi dispatcher: join word a + word b
  // word-final bare स्/र् (a compound-member citation spelled before its रुत्व→विसर्ग
  // completes, e.g. मनस्/पुनर् rather than मनः/पुनः) behaves identically to the same word
  // already spelled with its completed विसर्ग ending — redirect through that (already
  // correct) branch below instead of falling into the generic C्+C/C्+V handling, which
  // doesn't know about रुत्व. स् unconditionally rutva's to विसर्ग at word end, no
  // exception; बरे र् only does for the SAME closed word list already special-cased below
  // as `rAvyaya` (spelled here in its bare-र् form instead of its विसर्ग form) — a blanket
  // "any word ending in र्" redirect was tried and rejected (regressed 50 corpus cases,
  // e.g. अहर्+एव must keep its र् — day/अहन्-अहर् retains र् before a vowel, not this rule).
  // a word ending in a SHORT vowel (6.1.73 ह्रस्वस्य): a bare consonant (inherent अ), a short mātrā, or a short independent vowel
  var SHORTV = function (a) { var c = a[a.length - 1]; return isCons(c) || 'िुृॢ'.indexOf(c) >= 0 || 'अइउऋऌ'.indexOf(c) >= 0; };
  var LONGV = function (a) { var c = a[a.length - 1]; return 'ाीूॄॣेैोौ'.indexOf(c) >= 0 || 'आईऊॠॡएऐओऔ'.indexOf(c) >= 0; };
  var RAVYAYA_BARE_R = { 'पुनर्': 1, 'अन्तर्': 1, 'प्रातर्': 1, 'बहिर्': 1, 'आविर्': 1, 'तिरर्': 1, 'सुवर्': 1, 'अहर्': 1, 'मातर्': 1, 'पितर्': 1, 'भ्रातर्': 1 };
  function sandhiJoin(a, b, elideAv) {
    if (!a) return b; if (!b) return a;
    if (a.slice(-2) === 'स्') return sandhiJoin(a.slice(0, -2) + 'ः', b, elideAv);
    if (RAVYAYA_BARE_R[a]) return sandhiJoin(a.slice(0, -2) + 'ः', b, elideAv);
    // a क्विन् final becomes a velar at the पद end (8.2.62 क्विन्प्रत्ययस्य कुः), then voices as any क्. PRIMARY only for a word ENDING in
    // -दृश्/-स्पृश् after something (त्यदादिषु दृशोऽनालोचने कञ्च 3.2.60, स्पृशोऽनुदके क्विन् 3.2.58): अन्यादृगिति, भवादृगिति, अमूदृगित्यत्र (Kāśikā/SK),
    // ईदृगिति, स्वप्नदृक्. A BARE दृश्/स्पृश्/दिश् may be the root's own name (दृशित्येतेषाम् in the vṛttis, 2026-12-13 — the bare rule had turned it
    // into दृगित्येतेषाम्) or the noun (दृगञ्चल, दिक्परिसर): that form is only a sandhiJoinVariants option. Other श् finals untouched (8.2.36).
    if (/[ऀ-ॿ](?:दृ|स्पृ)श्$/.test(a)) return sandhiJoin(a.slice(0, -2) + 'क्', b, elideAv);   // a letter before it: «ज्ञा-श्रु-स्मृ-दृश्» (a hyphened list of roots) is not a compound in -दृश्
    var vs = b[0] in IM;
    if (a.endsWith('्')) {
      if (vs) {                                                             // C् + V → (voiced C) + mātrā(V)
        var jc = a[a.length - 2], pv = a[a.length - 3];
        if ((jc === 'न' || jc === 'ङ' || jc === 'ण') && ((pv >= 'क' && pv <= 'ह') || 'िुृॢ'.indexOf(pv) >= 0)) // ṅ/ṇ/n after a SHORT vowel doubles before a vowel (8.3.32): tiṣṭhan iti → tiṣṭhann iti
          return a + jc + IM[b[0]] + b.slice(1);                            //  न् + V → न्न + mātrā(V)  (long-vowel-final रामान् इति does NOT double)
        var jas = { 'क': 'ग', 'ख': 'ग', 'च': 'ज', 'छ': 'ज', 'ट': 'ड', 'ठ': 'ड', 'त': 'द', 'थ': 'द', 'प': 'ब', 'फ': 'ब' }[jc]; // jaś-tva: word-final stop voices before a vowel (tat eva → tad eva)
        return jas ? a.slice(0, -2) + jas + IM[b[0]] + b.slice(1) : a.slice(0, -1) + IM[b[0]] + b.slice(1);
      }
      var P = a[a.length - 2], Q = b[0], stem = a.slice(0, -2);              // consonant + consonant: dental त्/द् external sandhi (B1)
      if (P === 'म') return stem + 'ं' + b;                                  // word-final म् + any consonant → anusvāra (8.3.23 मोऽनुस्वारः), unconditional
      if (P === 'त' || P === 'द') {
        if (Q === 'च' || Q === 'छ') return stem + 'च्' + b;                  // ścutva:  तत्+च → तच्च
        if (Q === 'ज' || Q === 'झ') return stem + 'ज्' + b;                  //          तत्+ज → तज्ज
        if (Q === 'श') return stem + 'च्छ' + b.slice(1);                     // त्+श → च्छ
        if (Q === 'ट' || Q === 'ठ') return stem + 'ट्' + b;                  // ṣṭutva
        if (Q === 'ड' || Q === 'ढ') return stem + 'ड्' + b;
        if (Q === 'ल') return stem + 'ल्' + b;                              // त्+ल → ल्ल
        if (Q === 'ह') return stem + 'द्ध' + b.slice(1);                     // त्+ह → द्ध
        if ('ङञणनम'.indexOf(Q) >= 0) return stem + 'न्' + b;                 // यरोऽनुनासिके ऽनुनासिको वा (8.4.45): त्/द् + any nasal → न् (dental class's OWN nasal, not a copy of Q) — तत्+मयः→तन्मयः, NOT तम्मयः; same pattern as क्/ट्/प् below (line ~250), which already gets this right
        if (P === 'त' && 'गघजझडढदधबभयरवह'.indexOf(Q) >= 0) return stem + 'द्' + b; // त्+voiced → द्
      }                                                                      // (त्/द् before the rest of खर् — क ख प फ त थ स ष: चर्त्व, the general rule just below)
      if (P === 'न') {                                                       // word-final dental न् + voiceless stop → anusvāra + class sibilant (vikārān cet → vikārāṃś cet)
        if (Q === 'च' || Q === 'छ') return stem + 'ंश्' + b;                  // न्+c/ch → ṃś (रामान्+च → रामांश्च)
        if (Q === 'त' || Q === 'थ') return stem + 'ंस्' + b;                  // न्+t/th → ṃs
        if (Q === 'ट' || Q === 'ठ') return stem + 'ंष्' + b;                  // न्+ṭ/ṭh → ṃṣ
        if (Q === 'ल') return stem + 'ं' + 'ल्' + b;                          // न्+ल → ं + doubled ल्ल (श्रद्धावान्+लभते → श्रद्धावांल्लभते)
      }
      if (P === 'क' || P === 'ट' || P === 'प') {                             // word-final क्/ट्/प् voices/assimilates before a voiced sound (jaś-tva; before vowels handled above)
        if ('गघजझडढदधबभयरवह'.indexOf(Q) >= 0) return stem + { 'क': 'ग', 'ट': 'ड', 'प': 'ब' }[P] + '्' + b; // → voiced stop (samyak jñānam → samyag jñānam; vāk devī → vāg devī)
        if ('ङञणनम'.indexOf(Q) >= 0) return stem + { 'क': 'ङ', 'ट': 'ण', 'प': 'म' }[P] + '्' + b;          // → homorganic nasal before a nasal (vāk maya → vāṅ-maya; ṣaṭ māsa → ṣaṇ-māsa)
      }
      // चर्त्व — 8.4.55 खरि च: «खरि च परतो झलां चरादेशो भवति। जश्ग्रहणं नानुवर्तते» (Kāśikā; झलां from 8.4.53 झलां जश् झशि; SK: «खरि परे झलां
      // चरः स्युः … तच्छिवः»). A final stop before any खर् letter (क ख च छ ट ठ त थ प फ श ष स) becomes the चर् of ITS OWN class (स्थानेऽन्तरतमः
      // 1.1.50): क-वर्ग → क्, ट-वर्ग → ट्, त-वर्ग → त्, प-वर्ग → प् — तद्+साधारणम् → तत्साधारणम्, क्षुध्+पिपासा → क्षुत्पिपासा, त्रिष्टुब्+छन्दः →
      // त्रिष्टुप्छन्दः. Tripādī order is kept: 8.2.39 झलां जशोऽन्ते (the पद's citation द्/ग्/ड्/ब्) and the earlier 8.4.40 स्तोः श्चुना श्चुः /
      // 8.4.41 ष्टुना ष्टुः above (त्/द् + च/छ/ट/ठ, + श → च्छ by 8.4.63) come first; 8.4.55 then devoices what is left. Not here: a च-वर्ग final
      // (8.2.30 चोः कुः vs 8.2.36 व्रश्च… — which one depends on the word, not the letter) and ह्/sibilant finals; 8.4.56 वाऽवसाने is pause-only.
      // No ष्टुत्व for त्+ष (8.4.43 तोः षि) or for a पदान्त ट-वर्ग before a dental (8.4.42 न पदान्ताट्टोरनाम्): तद्+षट् → तत्षट्, षड्+सु → षट्सु.
      var CAR = { 'ख': 'क', 'ग': 'क', 'घ': 'क', 'ठ': 'ट', 'ड': 'ट', 'ढ': 'ट', 'थ': 'त', 'द': 'त', 'ध': 'त', 'फ': 'प', 'ब': 'प', 'भ': 'प' }[P];
      if (CAR && 'कखचछटठतथपफशषस'.indexOf(Q) >= 0) return stem + CAR + '्' + b;
      return a + b;                                                          // other C् + C → abut (क्/ट्/त्/प् before voiceless/sibilant stay; ङ्/ण् finals — see limitations)
    }
    if (a.endsWith('ं')) return vs ? a.slice(0, -1) + 'म' + IM[b[0]] + b.slice(1) : a + b; // word-final -ṃ(=-m) + V → m+mātrā
    if (a.endsWith('ः')) {                                                    // visarga sandhi
      var base = a.slice(0, -1);
      if (a === 'सः' || a === 'एषः') return b[0] === 'अ' ? base + 'ो' + b.slice(1) : base + b; // su-lopa (6.1.132): saḥ/eṣaḥ → sa/eṣa before all but 'a' (so'); only when saḥ/eṣaḥ leads
      var rAvyaya = { 'पुनः': 1, 'अन्तः': 1, 'प्रातः': 1, 'बहिः': 1, 'आविः': 1, 'तिरः': 1, 'सुवः': 1, 'अहः': 1, 'मातः': 1, 'पितः': 1, 'भ्रातः': 1 }[a];   // + the vocatives of ऋ-stems (मातः/पितः/भ्रातः): their visarga is the stem's own र् (मातर् → su-lopa 6.1.69 एङ्ह्रस्वात्सम्बुद्धेः; the र् becomes visarga only in pause, 8.3.15), so it stays र् before a vowel or a voiced sound — मातर्मम, मातरुपैति (Mūka Pañcaśatī prints; 2026-12-12). No other form ends so: the gen./abl. is मातुः/पितुः   // + सुवर् (vyāhṛti) and अहन् → अहर् (8.2.68 अहन्, 8.2.69 रोऽसुपि): सुवरिति, अहरिति (2026-11-22). NOT स्वः — usually the pronoun sva (स्वः = his own); the vyāhṛti स्वर् is a sandhiJoinVariants form // closed exception list: r-derived visarga (punar/antar/prātar/bahir/āvir/tiras), NOT the general as-stem → o pattern (BG 18.75-adjacent corpus regression: पुनर्विस्तरेण, not पुनोविस्तरेण)
      if (vs) {                                                              // + vowel
        if (base.endsWith('ा')) return base + b;                            //  āḥ + V → ā + V (hiatus)
        if ('िीुूृॄॢॣेैोौ'.indexOf(base[base.length - 1]) >= 0 || rAvyaya) return base + sandhiJoin('र्', b); //  (i/u/ṛ/e/o…)ḥ + V → r, r fuses with the vowel as mātrā (ज्ञानैः इति → ज्ञानैरिति)
        if (b[0] === 'अ') return base + 'ो' + b.slice(1);                    //  aḥ + a → o' (a elided)
        return base + b;                                                    //  aḥ + V(non-a) → a + V (hiatus, via yatva+lopa 8.3.17/8.3.19 — the following vowel stays independent/unmerged, e.g. rāmaḥ+āgacchati → rāma+āgacchati, NOT the savarna-dīrgha merge rāmāgacchati)
      }
      var sib = { 'च': 'श्', 'छ': 'श्', 'ट': 'ष्', 'ठ': 'ष्', 'त': 'स्', 'थ': 'स्' }[b[0]];
      if (sib) return base + sib + b;                                        //  ḥ → sibilant (ततः+च → ततश्च)
      if ('कखपफशषस'.indexOf(b[0]) >= 0) return a + b;                        //  ḥ retained (before k/kh/p/ph, ś/ṣ/s)
      if (base.endsWith('ा')) return base + b;                              //  āḥ + voiced cons → ā
      if (b[0] === 'र' && ('िीुूृॄॢॣेैोौ'.indexOf(base[base.length - 1]) >= 0 || rAvyaya)) {   // र् before र्: dropped, the vowel before it lengthened (8.3.14 रो रि + 6.3.111 ढ्रलोपे पूर्वस्य दीर्घोऽणः): पुनः+रमते → पुना रमते, हरिः+रम्यः → हरी रम्यः
        if (a === 'अहः') return 'अहो' + b;                                     //  but अहन् before रात्रि/रूप/रथन्तर → अहो (vārttika रूपरात्रिरथन्तरेषु रुत्वं वाच्यम् on 8.2.68): अहोरात्र
        var lv = base[base.length - 1], L = { 'ि': 'ी', 'ु': 'ू', 'ृ': 'ॄ' }[lv];
        return (L ? base.slice(0, -1) + L : isCons(lv) ? base + 'ा' : base) + b; }
      if ('िीुूृॄॢॣेैोौ'.indexOf(base[base.length - 1]) >= 0 || rAvyaya) return base + 'र्' + b; //  (i/u/ṛ/e/o…)ḥ + voiced cons → r
      return base + 'ो' + b;                                                //  aḥ + voiced cons → o
    }
    // तुक् before छ — 6.1.73 छे च («छकारे परतः संहितायां विषये ह्रस्वस्य तुगागमो भवति», Kāśikā; tuk = त्, then 8.4.40 श्चुत्व → च्: SK
    // «स्वच्छाया । शिवच्छाया»): a SHORT final vowel (a consonant's inherent अ, ि ु ृ ॢ, or a one-vowel word अ इ उ ऋ) before छ takes च् —
    // न+छायात्मा → नच्छायात्मा. After a LONG vowel at a पद end it is OPTIONAL (6.1.76 पदान्ताद्वा, overriding the obligatory 6.1.75 दीर्घात्
    // inside a word: «कुटीच्छाया, कुटीछाया», Kāśikā) — that form is a sandhiJoinVariants variant, the primary keeps छ. (6.1.74 आङ्माङोश्च makes
    // it obligatory after the preverb आ and the prohibitive मा — a matter of meaning, not of letters; the variant covers आच्छादयति / माच्छिदत्.)
    if (b[0] === 'छ' && SHORTV(a)) return a + 'च्' + b;
    if (/^ओ[मं]/.test(b) && (a.endsWith('ा') || isCons(a[a.length - 1])))   // पररूप (6.1.95 ओमाङोश्च): a/ā + ओम् → ओम् absorbs the vowel — सविता+ओम् → सवितोम्, तदा+ओम् → तदोम् (not vṛddhi सवितौम्)
      return (a.endsWith('ा') ? a.slice(0, -1) : a) + 'ो' + b.slice(1);
    return vowelSandhi(a, b, elideAv);                                       // vowel-final
  }

  // every legitimate surface form of a + b, the primary (sandhiJoin) first. sandhiJoin returns ONE form per junction — for e/o + a
  // dissimilar vowel the corpus's elided ayādi (ते इति → त इति), for ai/au the āvādi semivowel; texts also print the other form
  // (गो+आदयः → गवादयः, 6.1.78 एचोऽयवायावः without the optional lopa 8.3.19). For callers that must ALIGN a known split with a printed word
  // (lib/sandhi-align.js: exact pratīka cuts) rather than find text.
  function sandhiJoinVariants(a, b) {
    var out = [sandhiJoin(a, b)], add = function (x) { if (x && out.indexOf(x) < 0) out.push(x); };
    var lc = a && a[a.length - 1];
    if (b && b[0] in IM && b[0] !== 'अ' && (lc === 'े' || lc === 'ो')) add(a.slice(0, -1) + (lc === 'ो' ? 'व' : 'य') + IM[b[0]] + b.slice(1));   // ayādi, y/v kept
    if (b && b[0] in IM && (lc === 'ै' || lc === 'ौ')) { add(sandhiJoin(a, b, true)); add(sandhiJoin(a, b, false)); }   // āvādi, both forms
    // visarga before a sibilant: kept (the primary) or → that sibilant (8.3.34 विसर्जनीयस्य सः, optional by 8.3.36 वा शरि; श/ष by
    // 8.4.40/41) — prints write मनस्स्वलक्ष्ये, अर्थवन्तश्शमादयः, ह्यमनाश्शुभ्रः
    var a2 = a && a.slice(-2) === 'स्' ? a.slice(0, -2) + 'ः' : a;
    if (a2 && a2.endsWith('ः') && b && 'शषस'.indexOf(b[0]) >= 0) add(a2.slice(0, -1) + b[0] + '्' + b);
    // इस्/उस् (not a suffix) + क/ख/प/फ → ष् (8.3.41 इदुदुपधस्य चाप्रत्ययस्य): आविस्+कृणोमि → आविष्कृणोमि, निस्+काम → निष्काम
    if (a2 && /[िु]ः$/.test(a2) && b && 'कखपफ'.indexOf(b[0]) >= 0) add(a2.slice(0, -1) + 'ष्' + b);
    // अः (a-stem visarga, or a bare स्) + क/ख/प/फ → स्: the 8.3.38–48 family (8.3.46 अतः कृकमिकंसकुम्भपात्रकुशाकर्णीष्वनव्ययस्य in a compound —
    // श्रेयस्कर, अयस्कान्त; 8.3.40 नमस्पुरसोर्गत्योः — नमस्कुर्मः, पुरस्कृत्य; 8.3.42 तिरसोऽन्यतरस्याम् — तिरस्कार; 8.3.38 सोऽपदादौ — पयस्पाशम्;
    // 8.3.48 कस्कादिषु — भास्कर). Which word allows it is a matter of the word, so it is a VARIANT, never the primary; prints also extend it
    // (तमस्काण्ड, Mūka Pañcaśatī). 2026-12-12.
    if (a2 && /[क-ह]ः$/.test(a2) && b && 'कखपफ'.indexOf(b[0]) >= 0) add(a2.slice(0, -1) + 'स्' + b);
    // अ/आ + ओष्ठ/ओतु in a compound → पररूप ओ (vārttika ओत्वोष्ठयोः समासे वा on 6.1.94): बिम्बोष्ठ beside बिम्बौष्ठ, स्थूलोतु. Prints carry it outside a
    // compound too (इवोष्ठयोः); a variant only. 2026-12-12.
    if (a && b && /^ओ(ष्ठ|तु)/.test(b) && (a.endsWith('ा') || isCons(a[a.length - 1]))) add((a.endsWith('ा') ? a.slice(0, -1) : a) + 'ो' + b.slice(1));
    // bare दृश्/स्पृश्/दिश् (and prefixed -दिश्): the noun takes क्/ग् (8.2.62 — दृगञ्चल, दिक्परिसर, प्रदिक्), the root's name keeps श् (दृशिति) —
    // the क् form is offered here, the primary keeps श् (2026-12-13)
    if (a && b && /^(?:दृ|स्पृ)श्$|दिश्$/.test(a)) add(sandhiJoin(a.slice(0, -2) + 'क्', b));
    // तुक् before छ after a LONG final vowel: optional at a पद end (6.1.76 पदान्ताद्वा: «कुटीच्छाया, कुटीछाया», Kāśikā; SK «लक्ष्मीच्छाया ।
    // लक्ष्मीछाया») — लक्ष्मी+छाया → लक्ष्मीच्छाया beside the primary लक्ष्मीछाया
    if (a && b && b[0] === 'छ' && LONGV(a)) add(a + 'च्' + b);
    // the vyāhṛti स्वर् (r-final) beside the pronoun स्वः (sva): स्वरिति, स्वर्लोकः — a variant only, never the primary
    if (a2 === 'स्वः' && b) { if (b[0] in IM) add('स्वर' + IM[b[0]] + b.slice(1)); else if ('गघङजझञडढणदधनबभमयरलवह'.indexOf(b[0]) >= 0) add('स्वर्' + b); }
    // visarga before a sibilant that has a hard consonant after it: optionally dropped — vārttika on 8.3.36 «खर्परे शरि वा विसर्गलोपो
    // वक्तव्यः» (SK: रामस्थाता, हरिस्फुरति; vendored courses/sk_with_bm.json): अन्तः+स्था → अन्तस्था (2026-12-14)
    var a3 = a && /[क-ह][ा-ौ]?र्$/.test(a) ? a.slice(0, -2) + 'ः' : a2;   // an र्-final (अन्तर्, पुनर्) is a visarga before a hard consonant (8.3.15)
    if (a3 && /[क-ह][ा-ौ]?ः$/.test(a3) && b && /^[शषस]्[कखचछटठतथपफशषस]/.test(b)) add(a3.slice(0, -1) + b);
    // a पद-final म् before a stop: the anusvāra (8.3.23 मोऽनुस्वारः, the primary) or the stop's own-class nasal — 8.4.58 अनुस्वारस्य ययि
    // परसवर्णः, optional at a पद end by 8.4.59 वा पदान्तस्य: किम्+नु → किंनु / किन्नु, अहम्+कारः → अहंकारः / अहङ्कारः, सम्+कल्पः → सङ्कल्पः (2026-12-14)
    if (a && b && /म्$/.test(a) && HOMORG_NAS[b[0]]) add(a.slice(0, -2) + HOMORG_NAS[b[0]] + '्' + b);
    return out;
  }
  var HOMORG_NAS = {}; [['ङ', 'कखगघङ'], ['ञ', 'चछजझञ'], ['ण', 'टठडढण'], ['न', 'तथदधन'], ['म', 'पफबभम']].forEach(function (g) { g[1].split('').forEach(function (c) { HOMORG_NAS[c] = g[0]; }); });

  // ---- ITRANS → Devanāgarī (user convention: c=च, ch/C=छ, .a=ऽ, ~N=ङ, ~n=ञ, Sh/S=ष, RRi=ृ, M=ं, H=ः) ----
  var V = {
    a: ['अ', ''], aa: ['आ', 'ा'], A: ['आ', 'ा'], i: ['इ', 'ि'], ii: ['ई', 'ी'], I: ['ई', 'ी'], u: ['उ', 'ु'], uu: ['ऊ', 'ू'], U: ['ऊ', 'ू'],
    'RRi': ['ऋ', 'ृ'], 'R^i': ['ऋ', 'ृ'], 'RRI': ['ॠ', 'ॄ'], 'LLi': ['ऌ', 'ॢ'], e: ['ए', 'े'], ai: ['ऐ', 'ै'], o: ['ओ', 'ो'], au: ['औ', 'ौ']
  };
  var C = {
    k: 'क', kh: 'ख', g: 'ग', gh: 'घ', '~N': 'ङ', 'N^': 'ङ', c: 'च', ch: 'च', Ch: 'छ', chh: 'छ', j: 'ज', jh: 'झ', '~n': 'ञ', 'JN': 'ञ',
    T: 'ट', Th: 'ठ', D: 'ड', Dh: 'ढ', N: 'ण', t: 'त', th: 'थ', d: 'द', dh: 'ध', n: 'न', p: 'प', ph: 'फ', b: 'ब', bh: 'भ', m: 'म',
    y: 'य', r: 'र', l: 'ल', v: 'व', w: 'व', sh: 'श', Sh: 'ष', shh: 'ष', S: 'ष', s: 'स', h: 'ह', L: 'ळ', x: 'क्ष', kSh: 'क्ष', 'GY': 'ज्ञ', 'j~n': 'ज्ञ', dny: 'ज्ञ'
  };
  var SIGN = { M: 'ं', '.m': 'ं', H: 'ः', '.a': 'ऽ', '.n': 'ँ', '.h': '्', '|': '।' };
  var KEYS = Object.keys(V).concat(Object.keys(C)).concat(Object.keys(SIGN)).sort(function (a, b) { return b.length - a.length; });

  // ---- IAST → Devanāgarī (standard diacritic convention: ā ī ū ṛ ṝ ḷ ḹ ṅ ñ ṭ ḍ ṇ ś ṣ ṃ ḥ; case-insensitive,
  // unlike ITRANS where case is phonemic — matched only when a diacritic is present, see IAST_DIACRITICS) ----
  var V_IAST = {
    a: ['अ', ''], 'ā': ['आ', 'ा'], i: ['इ', 'ि'], 'ī': ['ई', 'ी'], u: ['उ', 'ु'], 'ū': ['ऊ', 'ू'],
    'ṛ': ['ऋ', 'ृ'], 'ṝ': ['ॠ', 'ॄ'], 'ḷ': ['ऌ', 'ॢ'], 'ḹ': ['ॡ', 'ॣ'], e: ['ए', 'े'], ai: ['ऐ', 'ै'], o: ['ओ', 'ो'], au: ['औ', 'ौ']
  };
  var C_IAST = {
    k: 'क', kh: 'ख', g: 'ग', gh: 'घ', 'ṅ': 'ङ', c: 'च', ch: 'छ', j: 'ज', jh: 'झ', 'ñ': 'ञ',
    'ṭ': 'ट', 'ṭh': 'ठ', 'ḍ': 'ड', 'ḍh': 'ढ', 'ṇ': 'ण', t: 'त', th: 'थ', d: 'द', dh: 'ध', n: 'न',
    p: 'प', ph: 'फ', b: 'ब', bh: 'भ', m: 'म', y: 'य', r: 'र', l: 'ल', v: 'व', 'ś': 'श', 'ṣ': 'ष', s: 'स', h: 'ह'
  };
  var SIGN_IAST = { 'ṃ': 'ं', 'ṁ': 'ं', 'ḥ': 'ः', "'": 'ऽ', '|': '।' };
  var KEYS_IAST = Object.keys(V_IAST).concat(Object.keys(C_IAST)).concat(Object.keys(SIGN_IAST)).sort(function (a, b) { return b.length - a.length; });
  var IAST_DIACRITICS = /[āīūṛṝḷḹṅñṭḍṇśṣṃṁḥ]/i; // presence of any of these is unambiguous: ITRANS is pure ASCII and never produces them

  // shared longest-match tokenizer for both ITRANS and IAST table sets
  function transliterateTable(s, V, C, SIGN, KEYS) {
    var out = '', p = false, i = 0;
    var fl = function () { if (p) { out += '्'; p = false; } };
    while (i < s.length) {
      var m = null;
      for (var ki = 0; ki < KEYS.length; ki++) { if (s.startsWith(KEYS[ki], i)) { m = KEYS[ki]; break; } }
      if (m === null) { fl(); out += s[i]; i++; continue; }
      if (C.hasOwnProperty(m)) { fl(); out += C[m]; p = true; }
      else if (V.hasOwnProperty(m)) { var av = V[m][0], bv = V[m][1]; if (p) { out += bv; p = false; } else out += av; }
      else { fl(); out += SIGN[m]; }
      i += m.length;
    }
    fl(); return out;
  }
  function toDeva(s) {
    s = s.normalize('NFC'); // IAST diacritics may arrive precomposed or decomposed depending on input method
    // ISO 15919 writes vocalic r/l with a RING below (r̥ = r + U+0325, l̥ = l + U+0325; long forms add a
    // macron U+0304); IAST writes them with a DOT below (ṛ=U+1E5B, ṝ, ḷ, ḹ). Windows/academic input often
    // produces the ISO-15919 ring form, which the IAST tables don't know — map it to the IAST equivalent
    // up front so it resolves correctly (else the r is read as a bare consonant, e.g. vṛ→व्र). Longer
    // (macron) form first. NFC orders ring-below (ccc 220) before macron (ccc 230).
    s = s.replace(/[rR]̥̄/g, 'ṝ').replace(/[rR]̥/g, 'ṛ').replace(/[lL]̥̄/g, 'ḹ').replace(/[lL]̥/g, 'ḷ');
    if (/[ऀ-ॿ]/.test(s)) return s;
    if (IAST_DIACRITICS.test(s)) return transliterateTable(s.toLowerCase(), V_IAST, C_IAST, SIGN_IAST, KEYS_IAST);
    return transliterateTable(s, V, C, SIGN, KEYS);
  }

  // FORCED-SCHEME converters (the script converter tool-translit.html, 2026-12-06): toDeva above GUESSES the scheme (Devanāgarī
  // passes through; IAST when a diacritic is present; else ITRANS); these take the scheme as given — same tables, same tokenizer,
  // same NFC + ISO-15919 ring folding. toDeva itself is unchanged.
  function romanPrep(s) { return s.normalize('NFC').replace(/[rR]̥̄/g, 'ṝ').replace(/[rR]̥/g, 'ṛ').replace(/[lL]̥̄/g, 'ḹ').replace(/[lL]̥/g, 'ḷ'); }
  function iastToDeva(s) { return transliterateTable(romanPrep(s).toLowerCase(), V_IAST, C_IAST, SIGN_IAST, KEYS_IAST); }
  function itransToDeva(s) { return transliterateTable(romanPrep(s), V, C, SIGN, KEYS); }
  var TABLES = { itrans: { V: V, C: C, SIGN: SIGN }, iast: { V: V_IAST, C: C_IAST, SIGN: SIGN_IAST }, IAST_DIACRITICS: IAST_DIACRITICS };

  // ---- highlighting helpers (return sentinel-marked plain text) ----
  function wrap(surface, a, b, noStart, expectedNasal) {
    if (!noStart) a = extendStart(surface, a);
    b = extendEnd(surface, b, expectedNasal);
    while (b > a && /[\s‌‍]/.test(surface[b - 1])) b--;   // trim a trailing space / ZW-joiner from the highlight
    var st = Math.max(0, a - 55), en = Math.min(surface.length, b + 70);
    return (st > 0 ? '…' : '') + surface.slice(st, a) + M1 + surface.slice(a, b) + M2 + surface.slice(b, en) + (en < surface.length ? '…' : '');
  }
  function wrapMulti(sent, spans) {
    var out = '', pos = 0;
    for (var i = 0; i < spans.length; i++) { var s = spans[i]; out += sent.slice(pos, s[0]) + M1 + sent.slice(s[0], s[1]) + M2; pos = s[1]; }
    return out + sent.slice(pos);
  }
  function snippetPlain(surface, q) { // exact/loose
    var r = normMap(surface), n = r.n, map = r.map, qn = normalize(q), k = IDX(n, qn);
    if (k >= 0) return wrap(surface, map[k], map[Math.min(k + qn.length, map.length - 1)]);
    var map2 = [], i; for (i = 0; i < n.length; i++) if (n[i] !== ' ') map2.push(map[i]); map2.push(surface.length);
    var n2 = n.replace(/ /g, ''), qc = normalize(q, true), k2 = IDX(n2, qc);
    if (k2 >= 0) return wrap(surface, map2[k2], map2[Math.min(k2 + qc.length, map2.length - 1)]);
    return surface.slice(0, 150) + (surface.length > 150 ? '…' : '');
  }
  function snippetAny(surface, cands, expectedNasal) { // try every {s, drop}; wrap the LONGEST match (not just the first found)
    var r = normMap(surface), n = r.n, map = r.map;
    var map2 = [], x; for (x = 0; x < n.length; x++) if (n[x] !== ' ') map2.push(map[x]); map2.push(surface.length);
    var n2 = n.replace(/ /g, '');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i]; if (!c.s) continue;
      var k, a, b;
      if (!c.drop) {
        if (c.requireGlued) {                                    // find the first occurrence preceded by a plain consonant (see gluedMatch)
          k = -1; var from0 = 0;
          while (true) { var i0 = IDX(n, c.s, from0); if (i0 < 0) break; if (i0 > 0 && isCons(n[i0 - 1])) { k = i0; break; } from0 = i0 + 1; }
        } else { k = IDX(n, c.s); }
        if (k < 0) continue; a = map[k]; b = map[Math.min(k + c.s.length, map.length - 1)];
      }
      else if (c.requireGlued) {                                 // same gate on the space-dropped text (multi-word mlsBareCombos)
        k = -1; var from2 = 0;
        while (true) { var i2 = IDX(n2, c.s, from2); if (i2 < 0) break; if (i2 > 0 && isCons(n2[i2 - 1])) { k = i2; break; } from2 = i2 + 1; }
        if (k < 0) continue; a = map2[k]; b = map2[Math.min(k + c.s.length, map2.length - 1)];
      }
      else { k = IDX(n2, c.s); if (k < 0) continue; a = map2[k]; b = map2[Math.min(k + c.s.length, map2.length - 1)]; }
      if (!best || (b - a) > (best.b - best.a)) best = { a: a, b: b, noStart: c.noStart };
    }
    if (best) return wrap(surface, best.a, best.b, best.noStart, expectedNasal);
    return surface.slice(0, 150) + (surface.length > 150 ? '…' : '');
  }
  // Is a term present in n? Two checks, DIFFERENT boundary rules for each, on purpose:
  //  1. The bare stem — KEEPS the word-boundary requirement (preceded by space or string-start).
  //     Common short stems (न, च, तत्...) would otherwise match as coincidental substrings inside
  //     unrelated words (tested 2026-07-27: dropping this made "na ca" jump 4582→12869 hits — च
  //     matched inside किञ्चन's ञ्च, an ordinary internal consonant cluster, not a real boundary;
  //     Devanagari conjuncts give no reliable local signal to tell a boundary from one).
  //  2. The RAW word's wide-tier right-edge sandhi variants — NO boundary requirement. These reuse
  //     the SAME candidates (jaśtva, ścutva/ṣṭutva/latva, savarṇa-dīrgha, yaṇ, stop→nasal) a solo
  //     single-word query already generates for "this word's own end glued onto an unknown
  //     neighbor" (matches() already checks these via plain .includes(), no boundary, for every
  //     non-cooccur mode) — safe to leave boundary-free because they're specific, sandhi-transformed
  //     strings, not bare short stems, so accidental substring collision is far less likely.
  //     Needs the word's OWN trailing halant/vowel to detect the pattern (jaśtva only fires when the
  //     form ends in a bare consonant + '्'), so it runs on the raw normalized WORD, not the
  //     already-stripSandhi'd STEM (प्रत्यक has its citation-form halant already removed).
  // Found 2026-07-27: cooccur query "mahat pratyak" missed Ka Up. 1.3.10 bhāṣya — प्रत्यक् is
  // compound-medial in महत्-प्रत्यक्-आत्मभूतम् AND sandhi-voices to प्रत्यग् there (jaśtva, क्→ग्
  // before the following vowel); the FIX is entirely in check 2 (प्रत्यग् is found boundary-free) —
  // check 1 stays exactly as strict as before, so short common terms don't regress.
  function hasTerm(n, stem, word) {
    var from = 0;
    while (true) {
      var i = IDX(n, stem, from);
      if (i < 0) break;
      if (i === 0 || n[i - 1] === ' ') return true;
      from = i + 1;
    }
    var variants = wideVariants(word);
    for (var vi = 0; vi < variants.length; vi++) if (variants[vi] !== stem && IDX(n, variants[vi]) >= 0) return true;
    return false;
  }
  // rightEdgeVariants(word, true) is pure — memoized so cooccur doesn't rebuild it for every sentence of every block (perf audit #4)
  var _wv = {}, _wvN = 0;
  function wideVariants(word) {
    if (!Object.prototype.hasOwnProperty.call(_wv, word)) { if (++_wvN > 500) { _wv = {}; _wvN = 1; } _wv[word] = rightEdgeVariants(word, true); }
    return _wv[word];
  }
  // Requires the match be immediately preceded by a plain CONSONANT — the specific signature of
  // म्+अ→bare-म-style absorption (the consonant keeps its own inherent अ, no halant, no mātrā left
  // behind). Used for mlsBare: an absorbed leading-अ leaves no visible trace, so a merely
  // "non-space-preceded" check isn't enough either — it would also accept the UNRELATED
  // े/ो-pūrvarūpa elision case (गुणेऽस्त्रियाम् normalizes to गुणेस्त्रियां, avagraha stripped,
  // leaving a vowel SIGN े immediately before, not a consonant), which mlsE already handles
  // correctly on its own, narrower terms. Requiring isCons() on the preceding character is what
  // actually distinguishes "a consonant just absorbed this अ" from any other adjacency.
  function gluedMatch(n, t) { var from = 0; while (true) { var i = IDX(n, t, from); if (i < 0) return false; if (i > 0 && isCons(n[i - 1])) return true; from = i + 1; } }
  function coMatch(surface, stems, words, nb) {
    if (!stems.length) return false;
    // nb = the block's normalize()d text. Every sentence's normalize() is a substring of it (verified over all 415,096 index
    // sentences, 2026-10-17), so a term hasTerm() can find in SOME sentence must also be in nb (stem or a variant). A block
    // missing any term can't match — skip the per-sentence split + re-normalize (~1 s per cooccur search → ~0.1 s; same hits).
    if (nb !== undefined) for (var q = 0; q < stems.length; q++) {
      if (IDX(nb, stems[q]) >= 0) continue;
      var vs = wideVariants(words[q]), ok = false;
      for (var r = 0; r < vs.length && !ok; r++) if (vs[r] !== stems[q] && IDX(nb, vs[r]) >= 0) ok = true;
      if (!ok) return false;
    }
    var sents = surface.split(/[।॥]/);
    for (var i = 0; i < sents.length; i++) { var sn = normalize(sents[i]); if (stems.every(function (t, ti) { return hasTerm(sn, t, words[ti]); })) return true; }
    return false;
  }
  function snippetCo(surface, stems, words) {
    var sents = surface.split(/[।॥]/);
    for (var si = 0; si < sents.length; si++) {
      var sent = sents[si], r = normMap(sent), n = r.n, map = r.map, spans = [], ok = true;
      for (var ti = 0; ti < stems.length; ti++) {
        var found = false, from0 = 0;
        // bare stem: boundary-checked, same rule as hasTerm's check 1
        while (true) { var i0 = IDX(n, stems[ti], from0); if (i0 < 0) break; if (i0 === 0 || n[i0 - 1] === ' ') { spans.push([map[i0], extendEnd(sent, map[Math.min(i0 + stems[ti].length, map.length - 1)])]); found = true; } from0 = i0 + 1; }
        // wide-tier variants: boundary-free, same rule as hasTerm's check 2 — but SKIP any variant
        // identical to the stem (rightEdgeVariants' own "core strip" often coincides exactly with
        // stripSandhi's stem for visarga/halant-final words, e.g. ततः → both give "तत"; without this
        // exclusion the stem would leak into the boundary-free pass through its own duplicate)
        var variants = rightEdgeVariants(words[ti], true);
        for (var vi = 0; vi < variants.length; vi++) {
          var v = variants[vi];
          if (v === stems[ti]) continue;
          var from1 = 0;
          while (true) { var i1 = IDX(n, v, from1); if (i1 < 0) break; spans.push([map[i1], extendEnd(sent, map[Math.min(i1 + v.length, map.length - 1)])]); found = true; from1 = i1 + 1; }
        }
        if (!found) { ok = false; break; }
      }
      if (ok) {
        spans.sort(function (a, b) { return a[0] - b[0]; });
        var mg = []; for (var j = 0; j < spans.length; j++) { var s = spans[j]; if (mg.length && s[0] <= mg[mg.length - 1][1]) mg[mg.length - 1][1] = Math.max(mg[mg.length - 1][1], s[1]); else mg.push([s[0], s[1]]); }
        return wrapMulti(sent, mg);
      }
    }
    return surface.slice(0, 180) + (surface.length > 180 ? '…' : '');
  }
  // ordered stem match; first stem must start at a word boundary (cuts mid-word noise)
  function stemMatch(n, stems) {
    var from = 0;
    while (true) {
      var i = IDX(n, stems[0], from); if (i < 0) return false;
      if (i === 0 || n[i - 1] === ' ') {
        var pos = i + stems[0].length, ok = true;
        for (var k = 1; k < stems.length; k++) { var j = IDX(n, stems[k], pos); if (j < 0) { ok = false; break; } pos = j + stems[k].length; }
        if (ok) return true;
      }
      from = i + 1;
    }
  }

  // ---- query expansion / matching / snippet (per mode) ----
  // `wide` = high-recall: drop the length gates on the leading-अ→ā and word-final-nasal→
  // anusvāra forms, so short sandhi-fused words (अर्थ in एवार्थ…) are still found. Floods
  // (e.g. ार्थ hits ~21% of a large corpus), so callers use it as a labeled fallback when
  // the precise pass returns zero — never as the silent default. See matches/snippet.
  function expandQuery(input, mode, wide) {
    var q = toDeva(input);
    var qn = normalize(q), qnc = normalize(q, true);
    // Normalize each query word ALONE (not the joined string): a word-final nasal must keep its
    // halant here (विकारान्) so sandhiJoin can apply its न-/ṅ-rules — the cross-word collapse to
    // anusvāra is an index-side canonicalization only.
    var words = q.split(/[\s।॥]+/).map(function (w) { return normalize(w); }).filter(function (x) { return x.length; });
    var stems = words.map(stripSandhi);
    var spaced = words.join(' '), abut = stems.join('');
    var joined = words.length > 1 ? normalize(words.reduce(function (a, w) { return sandhiJoin(a, w); }), true) : '';
    var mls = wide ? matraLead(stems[0]) : '';                                // single-word left-edge (vowel-initial, no leading अ). WIDE/dashed: a neighbor-fusion (the query's vowel written as a mātrā on an unknown PRECEDING consonant), so it belongs in the "possible" tier, not solid — ेव for evam coincides with देव etc.
    // single-word left-edge अ→ā: an अ-initial word can fuse onto a preceding a/ā as ā (sva+avidyā
    // → svāvidyā). WIDE-ONLY (dashed): a neighbor-fusion belongs in the "possible" tier, not solid
    // (ाविद्या coincides with महाविद्या). Its former ≥5 gate only ever kept it out of the SOLID pass;
    // now that it's wide-only that gate is moot, so short अ-forms are surfaced dashed (user refines).
    var mlsA = (wide && stems[0] && stems[0][0] === 'अ') ? 'ा' + stems[0].slice(1) : '';
    // leading-अ ELIDED form (pūrvarūpa: e/o + अ → अ elided; गुणे+अस्त्रियाम् → गुणेऽस्त्रियाम् →
    // normalized गुणेस्त्रियाम्). ANCHORED to the preceding े/ो: a BARE elided form (स्त्रिया)
    // false-matches the real, often antonym word everywhere (स्त्री ≠ अस्त्री, विद्या ≠ अविद्या);
    // since the elision only happens after e/o, the anchor keeps only genuine cases. WIDE-ONLY
    // + length-gated → labeled "possible". Array of the two anchors (े / ो).
    var mlsE = (wide && stems[0] && stems[0][0] === 'अ' && stems[0].length >= 5) ? ['े' + stems[0].slice(1), 'ो' + stems[0].slice(1)] : [];
    // single-word left-edge अ→(absorbed): an अ-initial word's leading अ vanishes with NO trace when
    // fused onto a preceding word ending in a plain consonant+halant (C्+अ → bare C, IM['अ']='' — the
    // default case in sandhiJoin's C्+V branch; distinct from mlsA's vowel+vowel savarṇa-dīrgha merge
    // and mlsE's े/ो-anchored elision — this is neither, the preceding sound is a bare consonant with
    // no vowel of its own). WIDE-ONLY (dashed), like mlsA.
    var mlsBare = (wide && stems[0] && stems[0][0] === 'अ') ? stems[0].slice(1) : '';
    // single-word right-edge: a word-final न्/ङ्/ण् doubles → anusvāra when sandhi'd before a
    // following vowel in the text (kurvan → कुर्वं, matching कुर्वन्नेवेह). See nasalAnusvara.
    var nasalA = nasalAnusvara(words[0] || '', wide);
    var leadA = function (w) { return w && w[0] === 'अ' ? 'ा' + w.slice(1) : matraLead(w); }; // phrase path also does अ→ā (savarṇa)
    var plw = leadA(words[0]), pls = leadA(stems[0]);
    var spacedM = plw ? [plw].concat(words.slice(1)).join(' ') : '';
    var abutM = pls ? [pls].concat(stems.slice(1)).join('') : '';
    var joinedM = (plw && words.length > 1) ? normalize([plw].concat(words.slice(1)).reduce(function (a, w) { return sandhiJoin(a, w); }), true) : '';
    // right-edge: last query word may be a COMPOUND member (or its ending sandhi'd with a
    // following word) — so also join with the last word STEMMED (trailing ending dropped),
    // matching as a prefix. (kṛtam abhojyam → kṛtamabhojya… in kṛtam-abhojya-bhojanādikam)
    var lastStem = stems.length ? stems[stems.length - 1] : '';
    var joinedStem = words.length > 1 ? normalize(words.slice(0, -1).concat([lastStem]).reduce(function (a, w) { return sandhiJoin(a, w); }), true) : '';
    var joinedMStem = (plw && words.length > 1) ? normalize([plw].concat(words.slice(1, -1)).concat([lastStem]).reduce(function (a, w) { return sandhiJoin(a, w); }), true) : '';
    // right-edge (vowel): a VOWEL-final last word can have its final vowel absorbed by a
    // following out-of-query word (jānāmi iti → jānāmīty-anubhavāt). Strip a trailing vowel
    // mātrā too, and match as a prefix.
    // Strip the trailing sign + a trailing long ā (ा) only. Rationale: a/ā + a following vowel →
    // guṇa/vṛddhi (e/o/ai/au) REPLACES the ā with a vowel none of the other right-edge candidates can
    // reconstruct, so the ending must be dropped to match the fused prefix (tathA→tath, vidyA→vidy).
    // Everything else is deliberately NOT stripped: the ik vowels (ि ी ु ू ृ) are covered by lastW
    // (savarṇa keeps ī/ū) + lastYan (yaṇ) + lastSavarnaDirgha (short i/u→long); a trailing े/ो is a
    // STEM vowel here (the word's true ending, e.g. buddheH→बुद्धे after visarga strip), not a mutable
    // sandhi ending, so stripping it (→बुद्ध) both over-reaches and floods. Stripping only ā also removes
    // the short-onset over-match that stripping ी caused (श्री→श्र matching श्रोत्र in तच्छ्रोत्रेण).
    var lastCore = (words.length ? words[words.length - 1] : '').replace(/[ःंँ्]+$/, '').replace(/ा$/, '');
    var joinedCore = words.length > 1 ? normalize(words.slice(0, -1).concat([lastCore]).reduce(function (a, w) { return sandhiJoin(a, w); }), true) : '';
    var joinedMCore = (plw && words.length > 1) ? normalize([plw].concat(words.slice(1, -1)).concat([lastCore]).reduce(function (a, w) { return sandhiJoin(a, w); }), true) : '';
    // break combinations: a phrase may cross daṇḍas / commas / compound boundaries where NO external
    // sandhi applies, mixed with boundaries that DO sandhi — and it may cross SEVERAL such breaks.
    // Enumerate all sandhi/abut choices at the internal boundaries (each a specific whole-phrase
    // string matched in the space-dropped index). Only boundaries where sandhi actually DIVERGES from
    // plain abutment are enumerated — consonant-consonant / retained-visarga boundaries collapse
    // (sandhi == abut) and are pinned, so 2^k stays small even for long queries. Each mask is also
    // emitted with the last word stemmed / cored (right-edge: last word may be a compound member or
    // fuse rightward with an out-of-query word). Only if divergent boundaries exceed the cap do we
    // fall back to all-sandhi + each single divergent break + all-abut.
    var combos = [], nb = words.length - 1, seen = {};
    var pushC = function (s) { if (s && !seen[s]) { seen[s] = 1; combos.push(s); } };
    // right-edge yaṇ: a vowel-final last word can turn its final i/u/ṛ into a semivowel before a
    // following out-of-query vowel (agni uṣṇa → agny-uṣṇa → अग्ंयु; jānāmi iti → jānāmīty…).
    var lastW = words.length ? words[words.length - 1] : '';
    var lastYan = YAN[lastW[lastW.length - 1]] ? lastW.slice(0, -1) + YAN[lastW[lastW.length - 1]] : '';
    // right-edge jaś-tva: a stop-final last word voices before a following out-of-query vowel and the
    // vowel fuses onto it as a mātrā, so the matchable prefix is the bare voiced stem (viruddhatvāt iti
    // → viruddhatvād ity… → विरुद्धत्वादि; the प्रेfix विरुद्धत्वाद matches).
    var lastJas = (lastW.slice(-1) === '्' && JAS[lastW.slice(-2, -1)]) ? lastW.slice(0, -2) + JAS[lastW.slice(-2, -1)] : '';
    // right-edge: last word's word-final nasal → anusvāra (doubled before a following out-of-query vowel)
    var lastNasalA = nasalAnusvara(lastW, wide);
    // right-edge: last word's word-final म् (already folded to ं by normalize()) reverts to a bare
    // म before a following out-of-query vowel (म्+V → म + mātra(V): akāyam avraṇam → akāyamavraṇam,
    // NOT anusvāra — that's only for म्+consonant). Without this, the only right-edge fallback is the
    // bare STEM (drops the म entirely), under-matching by one akṣara.
    var lastMBare = lastW.slice(-1) === 'ं' ? lastW.slice(0, -1) + 'म' : '';
    // right-edge consonant sandhi before an unknown FOLLOWING word (WIDE/dashed only, fixed traces):
    // stop→nasal (body+anusvāra: वाक्→वां, षट्→षं, तत्→तं, ककुप्→ककुं before a nasal), and त-final
    // ścutva/ṣṭutva/latva (त्→च/ज/ट/ड/ल). All are strict prefixes of the fused surface, embedded in a
    // multi-word joinMask string (prefixTruncation anchor). Gated to wide because the anusvāra form floods.
    var lastStopBody = (lastW.slice(-1) === '्' && STOPC[lastW.slice(-2, -1)]) ? lastW.slice(0, -2) : '';
    var lastStopNasal = lastStopBody ? lastStopBody + 'ं' : '';
    var lastTbody = (lastW.slice(-2) === 'त्' || lastW.slice(-2) === 'द्') ? lastW.slice(0, -2) : ''; // sandhiJoin treats त्/द् identically for ścutva/ṣṭutva/latva (उपनिषद्+शब्द → उपनिषच्छब्द), so the candidate generator must too
    var lastTvars = lastTbody ? [lastTbody + 'च', lastTbody + 'ज', lastTbody + 'ट', lastTbody + 'ड', lastTbody + 'ल'] : [];
    // right-edge savarṇa-dīrgha: a short-i/u/ṛ-final last word lengthens before the same following vowel
    // (gacchati + iti → gacchatīti). Fixed trace; wide/dashed.
    var lastSavarnaDirgha = SVDL[lastW.slice(-1)] ? lastW.slice(0, -1) + SVDL[lastW.slice(-1)] : '';
    var lastVars = words.length ? [lastW, lastStem, lastCore, lastYan, lastJas, lastNasalA, lastMBare]
      .concat(wide ? [lastStopNasal, lastSavarnaDirgha].concat(lastTvars) : [])
      .filter(function (x) { return x; }) : [];
    var joinMask = function (ws, mask, lastW, elideAv) {                      // full-phrase join over word-array ws; last word may be swapped for its stem/core
      var acc = ws[0];
      for (var wi = 1; wi < ws.length; wi++) { var w = (wi === ws.length - 1) ? lastW : ws[wi]; acc = (mask & (1 << (wi - 1))) ? sandhiJoin(acc, w, elideAv) : acc + w; }
      return normalize(acc, true);
    };
    // āvādi (ai/au + vowel) has TWO surface forms that both occur — semivowel (द्वाविमौ) and elided
    // (ता इति). sandhiJoin emits the semivowel by default; when the query has such a boundary we ALSO
    // enumerate the elided variant (elideAv) so both are matched.
    var hasAv = false;
    for (var av = 0; av < nb; av++) if ('ैौ'.indexOf(words[av].slice(-1)) >= 0 && (words[av + 1][0] in IM)) hasAv = true;
    var avModes = hasAv ? [false, true] : [false];
    if (words.length > 1) {
      var div = [], full = (1 << nb) - 1;                                     // boundaries where sandhi ≠ abut
      for (var bi = 0; bi < nb; bi++) if (normalize(sandhiJoin(words[bi], words[bi + 1]), true) !== normalize(words[bi] + words[bi + 1], true)) div.push(bi);
      // pada-split WORD variants: some editions (e.g. upasanayoga) separate words with the LEFT word's
      // sandhi-final change applied but the RIGHT word's initial vowel kept as a separate token —
      // पुनः→पुनर् आवर्तिनो (visarga→r), च अपि→चाप्य् अक्षरम् (final vowel→yaṇ semivowel+halant). Give each
      // non-final word such an alternate form and enumerate subsets; the sandhi/abut mask then yields
      // BOTH the fused (पुनरा / चाप्यक्षरम्) and the pada-separated (पुनर् आ / चाप्य् अक्षरम्) surfaces.
      // Inert otherwise (the alternate never occurs unless the edition actually split that way).
      var YANH = { 'ि': '्य्', 'ी': '्य्', 'ु': '्व्', 'ू': '्व्', 'ृ': '्र्', 'ॄ': '्र्' };
      var vIdx = [], vAlt = [];
      for (var ri = 0; ri < nb; ri++) {
        var rw = words[ri], alt = null;
        if (rw.slice(-1) === 'ः' && isCons(rw[rw.length - 2])) alt = rw.slice(0, -1) + 'र्';           // visarga r-stem
        else if (YANH[rw.slice(-1)]) alt = rw.slice(0, -1) + YANH[rw.slice(-1)];                       // final i/u/ṛ → semivowel + halant
        if (alt) { vIdx.push(ri); vAlt.push(alt); }
      }
      var vCap = (vIdx.length && div.length + vIdx.length <= 12) ? vIdx.length : 0; // bound total enumeration
      var wordSets = [];
      for (var wsub = 0; wsub < (1 << vCap); wsub++) {
        var arr = words.slice();
        for (var wk = 0; wk < vCap; wk++) if (wsub & (1 << wk)) arr[vIdx[wk]] = vAlt[wk];
        wordSets.push(arr);
      }
      var emitMask = function (mask) {
        for (var wsI = 0; wsI < wordSets.length; wsI++)
          for (var am = 0; am < avModes.length; am++)
            for (var lv = 0; lv < lastVars.length; lv++) pushC(joinMask(wordSets[wsI], mask, lastVars[lv], avModes[am]));
      };
      if (div.length <= 12) {                                                 // enumerate 2^k over divergent boundaries only (collapsing ones pinned to sandhi==abut)
        for (var sub = 0; sub < (1 << div.length); sub++) {
          var mask = full;
          for (var d = 0; d < div.length; d++) if (!(sub & (1 << d))) mask &= ~(1 << div[d]); // clear bit = abut at that divergent boundary
          emitMask(mask);
        }
      } else {                                                               // pathological: too many divergent boundaries — all-sandhi + each single divergent break + all-abut
        emitMask(full);
        for (var di = 0; di < div.length; di++) emitMask(full ^ (1 << div[di]));
        emitMask(0);
      }
    }
    // LEFT-edge first-word alternates: the query's FIRST word fused onto an unknown PRECEDING word,
    // where the boundary mutates the first word's START (WIDE/dashed, length-gated). Consonant ścutva
    // श→च्छ (paryagāt+śukram→…cchukram), and vowel guṇa/vṛddhi (i/ī→े, u/ū→ो, e→ै, o→ौ; paramātma+
    // upādhi→…mopādhi) + savarṇa-long (i→ी, u→ू). Each first-word form feeds the same phrase-join
    // machinery (parallel to plw), yielding left+right-edge combos; for a single-word query it is the
    // form itself. Mātrā-initial forms (vowel cases) anchor on the preceding word's consonant (noStart).
    var leftCombos = [], leftSpaced = [], seenLC = {};
    var pushLC = function (s) { if (s && !seenLC[s]) { seenLC[s] = 1; leftCombos.push(s); } };
    // mlsBare-derived LEFT×RIGHT products need the SAME "glued" correctness gate mlsBare itself has
    // (a bare-stem candidate with no mātrā/literal anchor of its own is only a valid अ-absorption
    // reading when it's immediately preceded by a bare consonant — see mlsBare's own comment) — so
    // they get a separate array threaded through matches()/snippet()/candidatesFor() with requireGlued,
    // instead of the plain-substring leftCombos (whose other members are all self-anchoring: mātrā-
    // initial, or the already-ungated sh→chh cluster).
    var mlsBareCombos = [], seenMBC = {};
    var pushMBC = function (s) { if (s && !seenMBC[s]) { seenMBC[s] = 1; mlsBareCombos.push(s); } };
    var firstAlts = [], w00 = words[0] || '';
    if (wide && w00[0] === 'श' && (stems[0] || '').length >= 4) firstAlts.push('च्छ' + w00.slice(1));
    if (wide && (stems[0] || '').length >= 5) {
      var GUNA = { 'इ': 'े', 'ई': 'े', 'उ': 'ो', 'ऊ': 'ो', 'ए': 'ै', 'ओ': 'ौ' }, LONG = { 'इ': 'ी', 'उ': 'ू' };
      if (GUNA[w00[0]]) firstAlts.push(GUNA[w00[0]] + w00.slice(1));
      if (LONG[w00[0]]) firstAlts.push(LONG[w00[0]] + w00.slice(1));
    }
    for (var fi = 0; fi < firstAlts.length; fi++) {
      var fa = firstAlts[fi];
      if (words.length === 1) {
        var fan = normalize(fa, true); pushLC(fan);
        // this left-edge candidate IS the whole query word, so its own right edge may ALSO fuse onto
        // an unknown FOLLOWING word (LEFT×RIGHT composition, v1.3.2) — e.g. sharman's sh→chh lead
        // (च्छर्मन्) also needs its न्-doubling→anusvāra tail (तच्छर्मन्निति). Subsumes the former
        // ad-hoc bare-म-only line (now just one of rightEdgeVariants' cases).
        var faRev = rightEdgeVariants(fan, wide);
        for (var fri = 0; fri < faRev.length; fri++) pushLC(normalize(faRev[fri], true));
        continue;
      }
      var faWords = [fa].concat(words.slice(1));
      leftSpaced.push(faWords.join(' '));
      for (var lv3 = 0; lv3 < lastVars.length; lv3++) pushLC(joinMask(faWords, (1 << nb) - 1, lastVars[lv3], false));
      pushLC(normalize(faWords.join(''), true));
    }
    // Multi-word phrase whose FIRST word is अ-initial, fused onto an unknown PRECEDING word: the अ is absorbed after a
    // consonant (आत्मानम् + अन्या → आत्मानमन्या — Mu.Up. 2.2.5, found 2026-10-20: "anyA vAchaH vimu~nchatha" missed the verse
    // itself) or elided after e/o (ते + अन्या → तेऽन्या). WIDE-ONLY ("possible" tier, labeled) — the same rule as the single-word
    // mlsBare / mlsE: dropping the अ erases the NEGATION prefix, so even a long phrase false-matches its opposite (अविज्ञात इति →
    // मन्ताऽविज्ञात|ो विज्ञातेति|) or a different word (अत्र भगवद्वाक्यं प्रमाणयति → त|त्र भगवद्वाक्यं…|, अतो → त|तो); measured
    // over 200 sampled अ-initial phrases × the whole index, ~40% of precise-tier additions were wrong. Bare forms go to
    // mlsBareCombos (glued gate: preceded by a consonant); e/o forms to leftCombos (self-anchoring, mātrā-initial).
    if (wide && words.length > 1 && w00[0] === 'अ' && w00.length > 1) {
      var absW = [w00.slice(1)].concat(words.slice(1)), eW = ['े', 'ो'].map(function (v) { return [v + w00.slice(1)].concat(words.slice(1)); });
      for (var lv4 = 0; lv4 < lastVars.length; lv4++) {
        pushMBC(joinMask(absW, (1 << nb) - 1, lastVars[lv4], false));
        for (var ei = 0; ei < eW.length; ei++) pushLC(joinMask(eW[ei], (1 << nb) - 1, lastVars[lv4], false));
      }
    }
    // Same LEFT×RIGHT composition for the OTHER single-word left-edge families — mls/mlsA (mātrā-
    // initial, self-anchoring) join leftCombos; mlsE (already an array, mātrā-initial) too; mlsBare
    // (bare-stem, needs the glued gate) goes to mlsBareCombos instead. Fixes: adri (mlsBare/mlsA ×
    // savarṇa), indu (mls × savarṇa).
    if (words.length === 1) {
      var mlsFamily = [mls, mlsA].concat(mlsE);
      for (var mfi = 0; mfi < mlsFamily.length; mfi++) {
        var mfRev = rightEdgeVariants(mlsFamily[mfi], wide);
        for (var mfr = 0; mfr < mfRev.length; mfr++) pushLC(normalize(mfRev[mfr], true));
      }
      var mbRev = rightEdgeVariants(mlsBare, wide);
      for (var mbr = 0; mbr < mbRev.length; mbr++) pushMBC(normalize(mbRev[mbr], true));
    }
    // single-word right-edge (WIDE/dashed): the sole query word's END fused onto an unknown FOLLOWING
    // word — jaśtva (tat→tad), savarṇa-dīrgha (gacchati→gacchatī), yaṇ (gati→gaty), and the a-class core
    // strip (vidyA→vidy, for guṇa/vṛddhi with an unknown following vowel). These last two (lastYan,
    // lastCore) prefix-match short cores, so they can flood — but per the never-suppress policy short
    // queries are surfaced (dashed) and the user refines; length-gated ≥5 as the interim stopgap.
    // The sole query word's full right-edge candidate set (jaśtva, savarṇa-long, yaṇ, a-class core,
    // stop→nasal, t-final ścutva/ṣṭutva/latva) fused onto an unknown FOLLOWING word. WIDE-only (dashed),
    // UNGATED per the never-suppress policy: even 2-char pronouns (tat→तं/तच/…) are surfaced, though they
    // match a large fraction of the corpus — the onus is on the user to refine. (When the flood
    // cap/disclosure lands, that manages the volume; nothing is ever suppressed.)
    var swRight = (wide && words.length === 1) ? [lastJas, lastSavarnaDirgha, lastYan, lastCore, lastStopNasal].concat(lastTvars).filter(function (x) { return x; }).map(function (x) { return normalize(x, true); }) : [];
    // PHRASE ANCHOR (2026-10-17 — Harsha: a 5-word sandhi query froze the browser; 58 precise / 138 wide candidates × 80k blocks
    // ≈ 6 s + 15 s per pass, re-run as each shard lands). The longest run of letters common to EVERY phrase candidate below
    // (space-dropped) is a NECESSARY condition for a phrase match: each candidate tested against _nc contains it, and the two
    // tested against _n (spaced / spacedM / leftSpaced) contain it once spaces are dropped — _nc is exactly _n without spaces
    // (normalize(x, true) === normalize(x).replace(/ /g, ''), verified over the whole index). So matches() may reject a block
    // lacking it before trying the candidates — the SAME hits, never fewer.
    // EVERY such common run is necessary, so all the maximal ones are required (one alone, e.g. त्म, barely filters).
    var anchors = [];
    if (words.length > 1 && mode === 'sandhi') {                                // only sandhi-mode matches() uses them (perf audit #5)
      var pc = [spaced, abut, joined, joinedStem, joinedCore, spacedM, abutM, joinedM, joinedMStem, joinedMCore].concat(combos, leftCombos, leftSpaced, mlsBareCombos)
        .filter(function (x) { return x; }).map(function (x) { return x.replace(/ /g, ''); });
      if (pc.length) {
        var sh = pc.reduce(function (a, x) { return x.length < a.length ? x : a; });
        var isCommon = function (sub) { for (var ci = 0; ci < pc.length; ci++) if (IDX(pc[ci], sub) < 0) return false; return true; };
        // Longest common run starting at each position, by a sliding window: if sh[st..st+L) is common so is sh[st+1..st+L), so
        // the window end never moves left — O(len) isCommon calls instead of O(len²) (a 4000-char paste took 9 s here). The kept
        // set is the same as before: every maximal common run (not inside another), longest first, then by position.
        var runs = [], end = 0;
        for (var st = 0; st < sh.length; st++) {
          if (end < st) end = st;
          while (end < sh.length && isCommon(sh.slice(st, end + 1))) end++;
          if (end - st >= 2) runs.push({ s: sh.slice(st, end), at: st });
        }
        runs.sort(function (a, b) { return (b.s.length - a.s.length) || (a.at - b.at); });
        for (var ri2 = 0; ri2 < runs.length; ri2++) {
          var rs = runs[ri2].s;
          if (!anchors.some(function (c) { return c.indexOf(rs) >= 0; })) anchors.push(rs);
        }
      }
    }
    return { q: q, qn: qn, qnc: qnc, mode: mode, anchors: anchors, words: words, stems: stems, spaced: spaced, abut: abut, joined: joined, joinedStem: joinedStem, joinedCore: joinedCore, mls: mls, mlsA: mlsA, spacedM: spacedM, abutM: abutM, joinedM: joinedM, joinedMStem: joinedMStem, joinedMCore: joinedMCore, nasalA: nasalA, mlsE: mlsE, mlsBare: mlsBare, combos: combos, leftCombos: leftCombos, leftSpaced: leftSpaced, mlsBareCombos: mlsBareCombos, swRight: swRight };
  }
  function prepBlock(surface) { return { s: surface, _n: normalize(surface), _nc: normalize(surface, true) }; }
  function matches(b, ex) {
    var mode = ex.mode;
    if (mode === 'exact') return HAS(b._n, ex.qn);
    if (mode === 'loose') return HAS(b._n, ex.qn) || HAS(b._nc, ex.qnc);
    if (mode === 'cooccur') return coMatch(b.s, ex.stems, ex.words, b._n);
    if (ex.stems.length <= 1) return !!(ex.stems[0] && (stemMatch(b._n, ex.stems) || HAS(b._nc, ex.stems[0]) || (ex.mls && HAS(b._nc, ex.mls)) || (ex.mlsA && HAS(b._nc, ex.mlsA)) || (ex.mlsE && ex.mlsE.some(function (s) { return HAS(b._nc, s); })) || (ex.mlsBare && gluedMatch(b._n, ex.mlsBare)) || (ex.nasalA && (stemMatch(b._n, [ex.nasalA]) || HAS(b._nc, ex.nasalA))) || (ex.leftCombos && ex.leftCombos.some(function (s) { return HAS(b._nc, s); })) || (ex.mlsBareCombos && ex.mlsBareCombos.some(function (s) { return gluedMatch(b._n, s); })) || (ex.swRight && ex.swRight.some(function (s) { return HAS(b._nc, s); }))));
    if (ex.anchors) for (var ai = 0; ai < ex.anchors.length; ai++) if (!HAS(b._nc, ex.anchors[ai])) return false;   // necessary (see expandQuery) — same hits, faster
    return HAS(b._n, ex.spaced) || HAS(b._nc, ex.abut) || (ex.joined && HAS(b._nc, ex.joined)) || (ex.joinedStem && HAS(b._nc, ex.joinedStem)) || (ex.joinedCore && HAS(b._nc, ex.joinedCore))
      || (ex.spacedM && HAS(b._n, ex.spacedM)) || (ex.abutM && HAS(b._nc, ex.abutM)) || (ex.joinedM && HAS(b._nc, ex.joinedM)) || (ex.joinedMStem && HAS(b._nc, ex.joinedMStem)) || (ex.joinedMCore && HAS(b._nc, ex.joinedMCore))
      || ex.combos.some(function (s) { return HAS(b._nc, s); })
      || (ex.leftCombos && ex.leftCombos.some(function (s) { return HAS(b._nc, s); })) || (ex.leftSpaced && ex.leftSpaced.some(function (s) { return HAS(b._n, s); }))
      || (ex.mlsBareCombos && ex.mlsBareCombos.some(function (s) { return gluedMatch(b._nc, s); }));
  }
  function snippet(b, ex) {
    var mode = ex.mode;
    if (mode === 'cooccur') return snippetCo(b.s, ex.stems, ex.words);
    if (mode !== 'sandhi') return snippetPlain(b.s, ex.q);
    // if the query's OWN last word ends in a word-final म् (e.g. उपनिषदम्), a stem-match ("उपनिषद")
    // should extend the highlight through a bare-म continuation (उपनिषदमधीमहे) that the lastMBare
    // sandhi transformation would produce — see extendEnd's comment. normalize() ALREADY folds a
    // word-final म्+halant to अनुस्वार ं unconditionally (even in isolation — 8.3.23 मोऽनुस्वारः is
    // the default citation convention), so ex.words[last] shows ं here, never a literal म्+halant.
    var lastRaw = ex.words.length ? ex.words[ex.words.length - 1] : '';
    var expectedNasal = (lastRaw.slice(-1) === 'ं') ? 'म' : '';
    if (ex.stems.length <= 1) return snippetAny(b.s, [{ s: ex.stems[0], drop: false }, { s: ex.mls, drop: false }, { s: ex.stems[0], drop: true }, { s: ex.mls, drop: true }, { s: ex.mlsA, drop: true }, { s: ex.mlsBare, drop: false, requireGlued: true }, { s: ex.nasalA, drop: false }, { s: ex.nasalA, drop: true }].concat(ex.mlsE.map(function (s) { return { s: s, drop: true, noStart: true }; })).concat(ex.leftCombos.map(function (s) { return { s: s, drop: true, noStart: true }; })).concat((ex.mlsBareCombos || []).map(function (s) { return { s: s, drop: false, requireGlued: true }; })).concat(ex.swRight.map(function (s) { return { s: s, drop: true }; })), expectedNasal);
    return snippetAny(b.s, [{ s: ex.spaced, drop: false }, { s: ex.joined, drop: true }, { s: ex.joinedStem, drop: true }, { s: ex.joinedCore, drop: true }, { s: ex.abut, drop: true }, { s: ex.spacedM, drop: false }, { s: ex.joinedM, drop: true }, { s: ex.joinedMStem, drop: true }, { s: ex.joinedMCore, drop: true }, { s: ex.abutM, drop: true }].concat(ex.combos.map(function (s) { return { s: s, drop: true }; })).concat(ex.leftCombos.map(function (s) { return { s: s, drop: true, noStart: true }; })).concat(ex.leftSpaced.map(function (s) { return { s: s, drop: false }; })).concat((ex.mlsBareCombos || []).map(function (s) { return { s: s, drop: true, requireGlued: true }; })), expectedNasal);
  }

  return {
    normalize: normalize, normMap: normMap, stripSandhi: stripSandhi, matraLead: matraLead, extendEnd: extendEnd, extendStart: extendStart, isCons: isCons,
    vowelSandhi: vowelSandhi, sandhiJoin: sandhiJoin, sandhiJoinVariants: sandhiJoinVariants, toDeva: toDeva, iastToDeva: iastToDeva, itransToDeva: itransToDeva, TABLES: TABLES, stemMatch: stemMatch, coMatch: coMatch, rightEdgeVariants: rightEdgeVariants,
    expandQuery: expandQuery, prepBlock: prepBlock, matches: matches, snippet: snippet,
    M1: M1, M2: M2
  };
});
