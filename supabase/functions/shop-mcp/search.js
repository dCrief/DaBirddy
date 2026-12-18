// Copy of cards/search.js (the website's card search). Keep the two the same.
// Card search for dabirddy.com/cards: search-as-you-type with typo tolerance and relevance ranking.
//
// Every card is indexed once into weighted words (name counts most, then number, set, printing),
// plus collector aliases the listing itself doesn't spell out:
//   ☆ cards       -> "gold star", "goldstar", "star"
//   Skyridge / Aquapolis cards numbered past the set's total -> "crystal"
//   δ             -> "delta species"
//   1st Edition   -> "first edition", "1st ed"
//   and set nicknames (FRLG, Holon, Neo, Base...).
// Neighbouring words are also joined ("fire red" -> "firered"), so spacing doesn't matter.
// A query word matches a card word exactly, as the start of it (the word being typed), or with a typo or
// two (longer words only; numbers never fuzzy). Every query word must match somewhere, apart from
// filler like "pokemon" or "card". Cards are ranked by how well and where the words matched.
// Used by cards/index.html (window.CardSearch) and by the tests (module.exports).
(function (root) {
  'use strict';

  var FILLER = { pokemon: 1, card: 1, cards: 1, the: 1, of: 1, and: 1, tcg: 1, a: 1, for: 1, sale: 1 };

  function norm(s) {
    return String(s == null ? '' : s)
      .replace(/☆|★/g, ' star ')
      .replace(/δ/g, ' delta ')
      .replace(/&/g, ' and ')
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/['’`]s\b/g, 's')
      .replace(/['’`]/g, '')
      .replace(/[^a-z0-9/]+/g, ' ')
      .trim();
  }
  function words(s) {
    var out = [];
    norm(s).split(/\s+/).forEach(function (w) {
      if (!w) return;
      if (w.indexOf('/') !== -1) {
        // "104/110": the whole number, and each side ("104", "110"), leading zeros dropped.
        out.push(w.replace(/\//g, ''));
        w.split('/').forEach(function (p) { if (p) out.push(p.replace(/^0+(?=\d)/, '')); });
      } else out.push(w.replace(/^0+(?=\d)/, ''));
    });
    return out;
  }

  // Set nicknames collectors search by.
  var SET_ALIASES = [
    [/fire ?red.*leaf ?green/i, 'frlg firered leafgreen fire red leaf green'],
    [/holon phantoms/i, 'holon'],
    [/^base( set)?$/i, 'base base set wotc'],
    [/^base set 2$/i, 'base 2 wotc'],
    [/^(jungle|fossil|team rocket|gym heroes|gym challenge|legendary collection)$/i, 'wotc vintage'],
    [/^neo /i, 'neo wotc vintage'],
    [/^(expedition|aquapolis|skyridge)/i, 'e reader ecard wotc vintage'],
    [/black star promo|promo/i, 'promo promos'],
    [/^pokemon go$/i, 'go'],
    [/evolving skies/i, 'evs'],
    [/scarlet ?& ?violet|^151$/i, 'sv']
  ];

  function aliases(c) {
    var out = [];
    var title = String(c.title || '');
    if (/☆|★|\bgold star\b/i.test(title)) out.push('gold star goldstar star');
    if (/δ|delta species/i.test(title + ' ' + (c.variant || ''))) out.push('delta species');
    if (/💫|swirl/i.test(title)) out.push('swirl');
    if (/\blv\.? ?x\b/i.test(title)) out.push('lvx level x');
    var m = /^([a-z]*)(\d+)\s*\/\s*(\d+)$/i.exec(String(c.number || '').trim());
    if (/skyridge|aquapolis/i.test(c.set || '') && m && Number(m[2]) > Number(m[3])) out.push('crystal crystal type secret rare');
    else if (m && Number(m[2]) > Number(m[3])) out.push('secret rare');
    var v = String(c.variant || '');
    if (/1st/i.test(v)) out.push('first edition 1st ed 1st edition');
    if (/reverse/i.test(v)) out.push('reverse holo rev holo reverse');
    if (/shadowless/i.test(v)) out.push('shadowless');
    SET_ALIASES.forEach(function (a) { if (a[0].test(String(c.set || '').trim())) out.push(a[1]); });
    if (c.category === 'graded') out.push('graded slab');
    if (c.category === 'sealed') out.push('sealed');
    return out.join(' ');
  }

  /** card -> { card, terms: { word: weight } } (the best weight a word has on the card). */
  function indexCard(c, categoryLabel) {
    var terms = {};
    function add(text, weight) {
      var ws = words(text);
      ws.forEach(function (w, i) {
        if (!(terms[w] >= weight)) terms[w] = weight;
        // Joined neighbours: "fire red" -> "firered", "charizard ex" -> "charizardex".
        if (i > 0 && !/\d/.test(w + ws[i - 1])) {
          var j = ws[i - 1] + w;
          if (!(terms[j] >= weight * 0.9)) terms[j] = weight * 0.9;
        }
      });
    }
    add(c.title, 3);
    add(c.number, 2.5);
    add(c.stock, 3);
    add(c.set, 2);
    add(aliases(c), 2);
    add(c.variant, 1.5);
    add(categoryLabel, 1);
    add(c.description, 0.6);
    return { card: c, terms: terms, title: norm(c.title) };
  }

  /** Edit distance with swaps (Damerau), giving up past `max`. */
  function distance(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    var prev2 = null, prev = [], cur, i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur = [i];
      var best = i;
      for (j = 1; j <= b.length; j++) {
        var cost = a[i - 1] === b[j - 1] ? 0 : 1;
        var v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
        cur[j] = v;
        if (v < best) best = v;
      }
      if (best > max) return max + 1;
      prev2 = prev; prev = cur;
    }
    return prev[b.length];
  }

  /** How well one query word fits a card word: 1 exact, 0.85 the start of it, 0.6 / 0.45 one or two typos. */
  function fit(q, w, typing) {
    if (q === w) return 1;
    var num = /\d/.test(q);
    if ((typing || q.length >= 3) && w.indexOf(q) === 0) return num ? 0.7 : 0.85;
    if (num || q.length < 4) return 0;
    var max = q.length >= 8 ? 2 : 1;
    var d = distance(q, w.slice(0, q.length + max), max);
    if (d > max) d = distance(q, w, max);
    if (d > max) return 0;
    return d === 0 ? 0.8 : d === 1 ? 0.6 : 0.45;
  }

  function scoreCard(entry, qs, phrase) {
    var total = 0, inTitle = 0;
    for (var i = 0; i < qs.length; i++) {
      var q = qs[i], typing = i === qs.length - 1, best = 0, bestW = 0;
      for (var w in entry.terms) {
        var f = fit(q, w, typing);
        if (!f) continue;
        var s = f * entry.terms[w];
        if (s > best) { best = s; bestW = entry.terms[w]; }
      }
      if (!best) {
        if (FILLER[q]) continue;
        return 0;
      }
      if (bestW >= 3 && best >= bestW * 0.8) inTitle++;
      total += best;
    }
    if (!total) return 0;
    if (qs.length > 1 && inTitle === qs.length) total += 2;
    if (phrase && entry.title.indexOf(phrase) !== -1) total += 3;
    if (phrase && entry.title === phrase) total += 2;
    return total;
  }

  /** The cards that match `query`, best first ([{ card, score }]); every card (score 0) when the query is empty. */
  function search(index, query) {
    var qs = words(query);
    if (!qs.length) return index.map(function (e) { return { card: e.card, score: 0 }; });
    var phrase = norm(query);
    var out = [];
    index.forEach(function (e, i) {
      var s = scoreCard(e, qs, phrase);
      if (s > 0) out.push({ card: e.card, score: s, i: i });
    });
    out.sort(function (a, b) { return b.score - a.score || a.i - b.i; });
    return out;
  }

  /**
   * A card's permanent page: /cards/c/<slug>/ ("pikachu-star-holon-phantoms-104-110-402a925b").
   * The id's first 8 characters keep it unique; the words are for people and search engines.
   * Same function on the site and in scripts/build-catalog.mjs, which writes the pages.
   */
  function slug(c) {
    var words = [String(c.title || '').replace(/💫\s*swirl\s*💫/gi, ' swirl '), c.set, c.number, c.variant].filter(Boolean).join(' ');
    var s = norm(words).replace(/\//g, ' ').replace(/\s+/g, '-').replace(/^-+|-+$/g, '');
    if (s.length > 70) s = s.slice(0, 70).replace(/-[^-]*$/, '');
    return (s ? s + '-' : '') + String(c.id).slice(0, 8).toLowerCase();
  }
  function pageUrl(c) { return 'https://dabirddy.com/cards/c/' + slug(c) + '/'; }

  function build(cards, categoryLabels) {
    return (cards || []).map(function (c) { return indexCard(c, (categoryLabels || {})[c.category] || ''); });
  }

  var api = { build: build, search: search, norm: norm, words: words, aliases: aliases, distance: distance, slug: slug, pageUrl: pageUrl };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CardSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
