(function () {
  // Zentraler Theme-Controller. Alle Theme-Regeln liegen
  // gescoped in EINEM Stylesheet, gesteuert ueber data-cd-* Attribute am <html>.
  // Umschalten = Attribut wechseln (window._cdSetTheme), kein Disable/Re-Inject.

  var st = window._cdTheme || { mode: 'dark', design: 'modern', accent: { from: '#F26A3F', to: '#E83B6E', mid: '#E8524F' } };

  // ---------- Farb-Helfer ----------

  function parseRGB(s) {
    if (!s) return null;
    s = s.trim();
    if (s[0] === '#') {
      var h = s.substring(1);
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      if (h.length !== 6) return null;
      var n = parseInt(h, 16);
      if (isNaN(n)) return null;
      return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
    }
    var i = s.indexOf('rgb');
    if (i >= 0) {
      var a = s.indexOf('(', i), b = s.indexOf(')', a);
      if (a < 0 || b < 0) return null;
      var p = s.substring(a + 1, b).split(/[\s,/]+/).filter(Boolean);
      if (p.length < 3) return null;
      var r = parseInt(p[0]), g = parseInt(p[1]), bl = parseInt(p[2]);
      if (isNaN(r) || isNaN(g) || isNaN(bl)) return null;
      return [r, g, bl];
    }
    var hi = s.indexOf('hsl');
    if (hi >= 0) {
      var ha = s.indexOf('(', hi), hb = s.indexOf(')', ha);
      if (ha < 0 || hb < 0) return null;
      var hp = s.substring(ha + 1, hb).split(/[\s,/]+/).filter(Boolean);
      if (hp.length < 3) return null;
      var hh = parseFloat(hp[0]), hs = parseFloat(hp[1]) / 100, hl = parseFloat(hp[2]) / 100;
      if (isNaN(hh) || isNaN(hs) || isNaN(hl)) return null;
      var c = (1 - Math.abs(2 * hl - 1)) * hs;
      var hp6 = (hh / 60) % 6;
      var x = c * (1 - Math.abs(hp6 % 2 - 1));
      var m = hl - c / 2, rr = 0, gg = 0, bb = 0;
      if (hp6 < 1) { rr = c; gg = x; }
      else if (hp6 < 2) { rr = x; gg = c; }
      else if (hp6 < 3) { gg = c; bb = x; }
      else if (hp6 < 4) { gg = x; bb = c; }
      else if (hp6 < 5) { rr = x; bb = c; }
      else { rr = c; bb = x; }
      return [Math.round((rr + m) * 255), Math.round((gg + m) * 255), Math.round((bb + m) * 255)];
    }
    return null;
  }

  // parseRGB versteht nur Hex/rgb()/hsl(). Modernere Syntax (oklch(), lab(), color-mix() usw.,
  // Tailwind-v4-Standard fuer Custom Properties) waere sonst nie als Orange erkennbar. Ueber
  // getComputedStyle liesse sich das nicht robust normalisieren: neuere Chromium-Versionen geben
  // oklch()/color-mix() unveraendert zurueck statt auf rgb() zu normalisieren (empirisch geprueft,
  // Electron 41 / Chromium 146). Ein 1x1-Canvas rendert dagegen immer als sRGB-Pixel, unabhaengig
  // vom verwendeten Farbraum. Nur als Fallback genutzt (teurer als parseRGB), daher erst wenn die
  // schnelle Regex-Pruefung nichts findet.
  var _colorCtx = null;
  var COLOR_SENTINEL = [1, 2, 3], COLOR_SENTINEL_HEX = '#010203';
  // Moderne Farbfunktionen, die parseRGB (nur Hex/rgb/hsl) nicht kann und die den
  // Canvas-Fallback rechtfertigen. color-mix vor color, damit die Alternation greift.
  var CD_COLORFN = /^\s*(oklch|oklab|lab|lch|hwb|color-mix|color)\(/i;
  function normalizeColor(v) {
    if (!_colorCtx) {
      var canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      _colorCtx = canvas.getContext('2d');
    }
    _colorCtx.fillStyle = COLOR_SENTINEL_HEX;
    _colorCtx.fillStyle = v;
    _colorCtx.fillRect(0, 0, 1, 1);
    var d = _colorCtx.getImageData(0, 0, 1, 1).data;
    if (d[0] === COLOR_SENTINEL[0] && d[1] === COLOR_SENTINEL[1] && d[2] === COLOR_SENTINEL[2]) return null;
    return 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')';
  }

  function isOrange(c) {
    return c[0] >= 175 && c[0] <= 235 && c[1] >= 75 && c[1] <= 135
      && c[2] >= 40 && c[2] <= 105 && c[0] - c[1] >= 55 && c[0] - c[2] >= 85;
  }

  // Dunkle Variablen der Seite nach Helligkeitssumme auf die Flaechenstufen des Modus ziehen,
  // damit Tokens die das statische Sheet nicht erwischt nicht als graue Inseln stehenbleiben.
  // dark und light fehlen: dark laeuft auf claude.ais Palette, light auf dem Invert-Filter.
  var SURFACE_STEPS = [30, 150, 200, 260, 330, 400];
  var SURFACE_PALETTE = {
    oled:     ['#030203', '#050306', '#120f12', '#1c181b', '#252023', '#2c2528'],
    midnight: ['#04070f', '#070c18', '#0d1526', '#151f36', '#1c2844', '#233052'],
    matrix:   ['#020403', '#040806', '#0b1610', '#122017', '#18291d', '#1f3325']
  };

  function surfaceMap(mode) {
    var pal = SURFACE_PALETTE[mode];
    if (!pal) return null;
    return function (c) {
      // Nur Grautoene sind Flaechen. Ohne die Pruefung wurden auch dunkle Akzentfarben zu Flaechen
      // (gemessen: --cds-fill-accent #257de0 und --cds-fill-brand wurden #2c2528, die Hover-Stufe blieb blau).
      if (Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) > 40) return null;
      var sum = c[0] + c[1] + c[2];
      for (var i = 0; i < SURFACE_STEPS.length; i++) if (sum < SURFACE_STEPS[i]) return pal[i];
      return null;
    };
  }

  // ---------- Surface-Luminanz (gegen Durchschlagen auf helle Sub-Apps) ----------
  // Misst die native Hintergrundhelligkeit, BEVOR OLED seinen eigenen bg setzt. Auf
  // hellen Seiten wird nie geschwaerzt -> Messung bleibt gueltig, keine Zirkularitaet.
  function measureSurface() {
    try {
      var el = document.body || document.documentElement;
      var c = parseRGB(getComputedStyle(el).backgroundColor);
      if (c) return (c[0] + c[1] + c[2]) < 360 ? 'dark' : 'light';
    } catch (e) {}
    return 'dark';
  }

  // ---------- Stylesheet-Helfer ----------

  function setSheet(id, css) {
    var sheet = document.getElementById(id);
    if (!sheet) {
      sheet = document.createElement('style');
      sheet.id = id;
      (document.head || document.documentElement).appendChild(sheet);
    }
    // Identisches CSS nicht neu setzen: textContent-Rewrite reparst das Sheet und
    // erzwingt einen vollen Style-Recalc. Bei Reinject/SPA-Nav ist das Sheet meist
    // unveraendert, der Guard spart den Recalc.
    if (sheet.textContent === css) return;
    sheet.textContent = css;
  }

  // ---------- Attribute + Accent-Variablen ----------

  function applyAttrs() {
    var de = document.documentElement;
    // Das Anti-FOUC-Sheet aus dem Preload (preload-content.js) hat im OLED-Mode body schon
    // geschwaerzt. Es ENTFERNEN, bevor wir die Surface messen, sonst misst der Luminanz-Gate
    // das geschwaerzte body und OLED schlaegt faelschlich auf helle Sub-Apps durch. Der
    // Controller uebernimmt ab hier per cd-theme-static (gleicher synchroner Lauf, kein Repaint).
    var pre = document.getElementById('cd-theme-preload');
    if (pre) pre.remove();
    de.style.removeProperty('background-color');
    de.setAttribute('data-cd-surface', measureSurface());
    de.setAttribute('data-cd-theme', st.mode);
    de.setAttribute('data-cd-design', st.design);
    var rainAn = (st.mode === 'matrix' && st.rain);
    de.setAttribute('data-cd-rain', (rainAn && ensureRain(rainAn)) ? 'on' : 'off');
    var ac = st.accent || {};
    de.style.setProperty('--cd-accent-from', ac.from || '#F26A3F');
    de.style.setProperty('--cd-accent-to', ac.to || '#E83B6E');
    // claude.ais eigener Brand-Ton faerbt unter anderem den Sende-Pfeil im Composer. Er muss
    // dem Theme folgen und beim Zurueckschalten wieder verschwinden, darum inline statt im
    // gecachten Variablen-Sheet. Nur als HSL-Komponenten schreiben: die Seite konsumiert das
    // als hsl(var(--accent-brand)), ein Hex-Wert macht die Deklaration ungueltig und die
    // Brand-Icons fallen auf Grau (deshalb steht die Variable auch in VAR_SKIP).
    var brand = ac.brandHsl;
    if (brand && /^[\d.]+\s+[\d.]+%\s+[\d.]+%$/.test(brand)) de.style.setProperty('--accent-brand', brand, 'important');
    else de.style.removeProperty('--accent-brand');
  }

  // ---------- Statisches Stylesheet (aus gemeinsamer Quelle) ----------
  // buildStaticCSS + sparkleBg liegen in inject/theme-static.js (window.cdThemeStatic),
  // damit main.js dasselbe Sheet fuer den document-start-Preload erzeugen kann und beide
  // nicht auseinanderlaufen. main prependet theme-static.js vor diesem Script.
  function buildStaticCSS() {
    return window.cdThemeStatic.buildStaticCSS(st);
  }

  // ---------- Dynamische CSS-Variablen-Remaps (gescoped) ----------
  // Modern: orange Variablen -> Brand-Mid. OLED/Mitternachtsblau/Matrix: dunkle Variablen -> Flaechenstufen (surfaceMap).
  var _varsKey = '';
  // Variablen, die claude.ai nicht als fertige Farbe konsumiert. Ein Hex-Wert macht dort
  // die Deklaration ungueltig, die Farbe faellt auf inherit zurueck und Brand-Icons
  // (z.B. der Stern im Greeting, .text-accent-brand + fill-current) werden grau statt
  // umgefaerbt. Gemessen: mit Override rgb(195,194,183), ohne rgb(217,119,87).
  // Diese Variablen daher nicht anfassen, das Recoloring laeuft ueber die .text-accent-brand-Regel in buildVarsCSS.
  var VAR_SKIP = { '--accent-brand': 1 };

  // Nummerierte Stufen einer Farbskala (--cds-red-350, --cds-orange-350, ...). Das
  // Brand-Recoloring ersetzt jede orange Variable durch EINEN Wert; bei einer Skala
  // faellt damit Stufe auf Stufe und benachbarte Toene werden ununterscheidbar. Im
  // Design-Feature, das eine eigene abgestufte Palette faehrt, sah man genau das.
  // Semantische Akzente (--om-accent-primary, --cds-clay, --qk-send-bg) haben keine
  // Stufennummer und werden weiterhin umgefaerbt.
  var VAR_SCALE_RE = /-\d{2,4}$/;

  // Selektoren, die als Nachfahre nie matchen: der html-Scope deckt sie schon ab.
  var SELF_SEL_RE = /^(:root|html|\*)$/;

  // Trennt nur an Kommas auf oberster Ebene, nicht in :is(...)/:not(...)/[attr="a,b"] und nicht
  // nach Backslash (Tailwind escaped Klammern und Kommas im Klassennamen).
  function splitSel(s) {
    var out = [], depth = 0, quote = '', start = 0;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '\\') i++;
      else if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') { if (depth > 0) depth--; }
      else if (ch === ',' && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
    }
    out.push(s.slice(start));
    return out;
  }

  // claude.ai definiert die --cds-Palette nicht nur auf :root, sondern ein zweites Mal auf
  // .cds-root-Containern mitten im Baum. Ein Override nur am <html> wird dort neu gesetzt
  // und alles darunter erbt wieder das Original (gemessen am Spark-Logo im Chat: fill
  // faellt auf den Attribut-Fallback var(--cds-clay, #d97757) zurueck). Deshalb merken,
  // unter welchen Selektoren die Palette sonst noch definiert wird, und dort ebenfalls
  // ueberschreiben. Gesammelt statt fest verdrahtet, damit eine umbenannte Klasse folgt.
  function collectSel(selectorText, bag) {
    var parts = splitSel(String(selectorText));
    for (var i = 0; i < parts.length; i++) {
      var one = parts[i].trim();
      if (one && !SELF_SEL_RE.test(one)) bag[one] = 1;
    }
  }

  // Rang 1 = gilt nur im Dark-Kontext, Rang 0 = Basis. claude.ai faehrt immer dunkel, die
  // Dark-Definition ist also die massgebliche. Neuere Seiten (Login) schreiben den Kontext als
  // [data-mode="dark"] oder :not([data-mode="light"]); ein Selektor, der zugleich
  // [data-mode="light"] nennt, ist die gemeinsame Basis beider Modi.
  function darkRank(sel) {
    if (sel.indexOf('.dark') >= 0 || /data-theme=["']dark/.test(sel)) return 1;
    var s = sel.replace(/:not\(\[data-mode=["']light["']\]\)/g, ' NOTLIGHT ');
    if (/data-mode=["']light/.test(s)) return 0;
    return (/data-mode=["']dark/.test(s) || s.indexOf('NOTLIGHT') >= 0) ? 1 : 0;
  }

  // Die Login-Seite definiert ihre Dark-Tokens in @media-Bloecken. Nur Bloecke, deren Bedingung
  // gerade zutrifft, sonst gewinnen etwa die prefers-contrast-Werte.
  function flatRules(list, out) {
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r.style) out.push(r);
      else if (r.cssRules && (!r.media || window.matchMedia(r.media.mediaText).matches)) flatRules(r.cssRules, out);
    }
    return out;
  }

  function buildVarsCSS() {
    // Cache: nur neu scannen, wenn sich Design/Mode/Akzent oder die Anzahl Stylesheets aendert
    // (Letzteres faengt nachgeladenes claude.ai-CSS ab). Spart teure Rescans. Der Akzent muss
    // rein, weil Neon und Modern beide als design="modern" laufen.
    var key = st.design + '|' + st.mode + '|' + (st.accent && st.accent.mid) + '|' + document.styleSheets.length;
    if (key === _varsKey && document.getElementById('cd-theme-vars')) return;
    _varsKey = key;
    var modern = '', oled = '', seenM = {}, modernSel = {}, mid = st.accent.mid || '#E8524F';
    var mapSurface = surfaceMap(st.mode);
    // Ein Token kann mehrfach definiert sein, hell unter :root und dunkel unter
    // [data-theme="dark"]. Die dunkle Definition ist die, die unter OLED wirklich gilt,
    // also muss sie gewinnen. Wert und Rang getrennt merken, damit eine dark-Definition
    // ein frueheres Mapping auch dann verdraengt, wenn surfaceMap sie gar nicht mappt.
    var oledVal = {}, oledRank = {};
    try {
      for (var i = 0; i < document.styleSheets.length; i++) {
        // Eigene Sheets nicht lesen: sonst landen unsere Overrides wieder in der Palette.
        var own = document.styleSheets[i].ownerNode, oid = own && own.id;
        if (oid === 'cd-theme-static' || oid === 'cd-theme-vars') continue;
        var cr;
        try { cr = document.styleSheets[i].cssRules; } catch (e) { continue; }
        if (!cr) continue;
        cr = flatRules(cr, []);
        for (var j = 0; j < cr.length; j++) {
          var rule = cr[j];
          if (!rule.style || !rule.selectorText) continue;
          var sel = rule.selectorText;
          var isRoot = sel.indexOf(':root') >= 0 || sel.indexOf('.dark') >= 0
            || sel.indexOf('[data-theme') >= 0 || sel.indexOf('[data-mode') >= 0
            || sel === 'html' || sel === 'body' || sel === '*';
          var rank = darkRank(sel);
          for (var k = 0; k < rule.style.length; k++) {
            var prop = rule.style[k];
            if (prop.indexOf('--') !== 0) continue;
            var val = rule.style.getPropertyValue(prop);
            var c = parseRGB(val);
            // Canvas-Fallback (GPU-Readback) nur fuer moderne Farbfunktionen, die parseRGB
            // nicht kennt. var()/calc()/cubic-bezier()/gradient/url() liefern ohnehin kein
            // Pixel (ungueltiges fillStyle -> null); frueher liefen dafuer hunderte
            // verschwendete Readbacks pro Scan.
            if (!c && CD_COLORFN.test(val)) c = parseRGB(normalizeColor(val));
            // Eine Dark-Definition per var() (Login: --fill-primary: var(--gray-50)) hebt ein
            // Mapping aus der Basis auf, sonst bliebe deren Wert stehen.
            if (!c && mapSurface && isRoot && val.indexOf('var(') >= 0
                && oledRank[prop] !== undefined && rank >= oledRank[prop]) {
              oledVal[prop] = null;
              oledRank[prop] = rank;
            }
            if (!c) continue;
            // Brand-Recoloring (orange -> Brand-Rot) im Light-Mode NICHT anwenden,
            // sonst wirkt das warme Weiss roetlich. Nur Dark/OLED.
            if (st.design === 'modern' && st.mode !== 'light' && isOrange(c)
                && !VAR_SKIP[prop] && !VAR_SCALE_RE.test(prop)) {
              if (!seenM[prop]) { modern += prop + ':' + mid + ' !important;'; seenM[prop] = true; }
              collectSel(sel, modernSel);
            }
            if (mapSurface && isRoot && (oledRank[prop] === undefined || rank >= oledRank[prop])) {
              oledVal[prop] = mapSurface(c);
              oledRank[prop] = rank;
            }
          }
        }
      }
    } catch (e) {}
    for (var p in oledVal) if (oledVal[p]) oled += p + ':' + oledVal[p] + ' !important;';
    var css = '';
    if (modern) {
      css += 'html[data-cd-design="modern"]{' + modern + '}';
      var nested = Object.keys(modernSel);
      // :is() ist fehlertolerant: ein Selektor, den der Parser nicht kennt, faellt einzeln
      // raus statt die ganze Regel zu kippen.
      if (nested.length)
        css += 'html[data-cd-design="modern"] :is(' + nested.join(',') + '){' + modern + '}';
    }
    // Ersatz fuer das ausgelassene --accent-brand: die Utility-Klasse direkt einfaerben.
    // color statt fill, weil die Icons per fill-current/currentColor erben.
    // Anders als der Variablen-Scan darueber gilt das auch im Hell-Modus: hier faerbt sich
    // nur eine Icon-Utility, keine Flaeche, das warme Weiss bleibt also warm.
    if (st.design === 'modern')
      css += 'html[data-cd-design="modern"] .text-accent-brand{color:' + mid + ' !important}';
    if (oled) css += 'html[data-cd-theme="' + st.mode + '"][data-cd-surface="dark"]{' + oled + '}';
    setSheet('cd-theme-vars', css);
    // Im OLED/Modern leeres Scan-Ergebnis = claude.ai-CSS war noch nicht (ganz) geladen.
    // Cache-Key nicht festschreiben, damit der naechste applyAll/_cdSetTheme neu scannt.
    // Auf die Scan-Treffer pruefen, nicht auf css: die .text-accent-brand-Regel wird
    // unabhaengig vom Scan emittiert und wuerde den Rescan sonst faelschlich unterdruecken.
    if (!modern && !oled && (mapSurface || (st.design === 'modern' && st.mode !== 'light'))) _varsKey = '';
  }

  // ---------- Composer taggen ----------

  function findComposerFieldset() {
    var inputs = document.querySelectorAll('[contenteditable="true"], .ProseMirror, textarea');
    for (var i = 0; i < inputs.length; i++) {
      var node = inputs[i];
      for (var d = 0; d < 10 && node; d++) {
        node = node.parentElement;
        if (node && node.tagName === 'FIELDSET' && !node.querySelector('fieldset')) return node;
      }
    }
    return null;
  }
  function tagComposer() {
    var fs = findComposerFieldset();
    var card = fs, br = 0;
    if (fs) {
      try {
        br = parseFloat(getComputedStyle(fs).borderRadius) || 0;
        // claude.ai legt die sichtbare Rundung auf ein inneres DIV, das Fieldset selbst hat 0.
        // Der Ring muss an dieses DIV: im Chat stecken Disclaimer und Modellwahl als Fusszeile
        // im selben Fieldset, am Fieldset rahmte der Ring beides mit ein.
        if (!br) {
          var kids = fs.querySelectorAll('*');
          for (var i = 0; i < kids.length; i++) {
            if (kids[i].offsetWidth < fs.offsetWidth - 4) continue;
            var kb = parseFloat(getComputedStyle(kids[i]).borderRadius) || 0;
            if (kb) { card = kids[i]; br = kb; break; }
          }
        }
      } catch (e) {}
    }
    var prev = document.querySelector('.cd-composer');
    if (prev && prev !== card) { prev.classList.remove('cd-composer'); prev.style.removeProperty('--cd-composer-radius'); }
    if (card) {
      if (!card.classList.contains('cd-composer')) card.classList.add('cd-composer');
      card.style.setProperty('--cd-composer-radius', ((br || 12) + 2) + 'px');
    }
  }

  // Ersetzt die frueheren body:has(...)-Regeln: ein einziges querySelector pro
  // gedrosseltem Mutations-Batch (OLED, Mitternachtsblau, Matrix) statt :has()-Auswertung bei jedem
  // Style-Recalc. Setzt data-cd-modal am <html>, worauf das statische Sheet reagiert.
  function updateModalFlag() {
    var de = document.documentElement;
    if (st.mode !== 'oled' && st.mode !== 'midnight' && st.mode !== 'matrix') { if (de.hasAttribute('data-cd-modal')) de.removeAttribute('data-cd-modal'); return; }
    var open = !!document.querySelector('[role="dialog"],[aria-modal="true"]');
    if (open === de.hasAttribute('data-cd-modal')) return;
    if (open) de.setAttribute('data-cd-modal', ''); else de.removeAttribute('data-cd-modal');
  }

  // ---------- Sicherheitsnetz gegen graue Flaechen ----------
  // claude.ai bringt mit Experimenten neue Flaechen-Tokens, die das Sheet noch nicht kennt;
  // die stehen dann als neutrales Grau im dunklen Theme. Stichprobe ueber den Viewport, die
  // oberste deckende Flaeche je Punkt, neutrales Grau ab Panelgroesse bekommt data-cd-heal
  // und das Sheet zieht es auf die Theme-Stufe. scripts/theme-check.mjs meldet diese Treffer.
  var HEAL_SKIP = { IMG: 1, VIDEO: 1, CANVAS: 1, IFRAME: 1, PICTURE: 1, svg: 1, HTML: 1, BODY: 1 };
  var HEAL_KEEP = ':hover,[aria-selected="true"],[aria-current],[data-state="active"],[data-cd-heal]';
  // Deckende Hintergrundfarbe als [r,g,b], sonst null. Chromium liefert je nach Quelle rgb(),
  // color(srgb 0..1) oder oklch() unveraendert; alles mit Alpha unter 1 gilt als durchsichtig.
  function bgRGB(s) {
    var m = s.match(/[\d.]+/g);
    if (!m || m.length < 3 || (m.length > 3 && +m[3] < 1)) return null;
    if (s.indexOf('rgb') === 0) return [+m[0], +m[1], +m[2]];
    if (s.indexOf('color(srgb ') === 0) return [Math.round(m[0] * 255), Math.round(m[1] * 255), Math.round(m[2] * 255)];
    return parseRGB(normalizeColor(s));
  }
  function healGrey() {
    var cur = window._cdTheme || st, de = document.documentElement, w = innerWidth, h = innerHeight;
    if (!surfaceMap(cur.mode) || de.getAttribute('data-cd-surface') !== 'dark'
        || !document.getElementById('cd-theme-static') || !w || !h) return;
    // ponytail: 8x6-Raster, ~4ms pro Lauf (gemessen 1521x840). Flaechen unter ~190x140 kann es verfehlen.
    for (var y = 0.5; y < 6; y++) for (var x = 0.5; x < 8; x++) {
      var stack = document.elementsFromPoint(x * w / 8, y * h / 6);
      for (var i = 0; i < stack.length; i++) {
        var el = stack[i];
        if (HEAL_SKIP[el.tagName]) break;
        var c = bgRGB(getComputedStyle(el).backgroundColor);
        if (!c) continue;
        var r = c[0], g = c[1], b = c[2], rc;
        // Exakt neutral: die eigenen Stufen sind getoent (#120f12, #0d1526, #0b1610) und fallen raus.
        if (Math.max(r, g, b) - Math.min(r, g, b) <= 2 && r >= 18 && r <= 90
            && (rc = el.getBoundingClientRect()).width >= 120 && rc.height >= 60 && !el.matches(HEAL_KEEP)
            // Mitten in einer Transition steht noch der alte Wert; in verdeckten Fenstern bleibt sie bei t=0 stehen.
            && !el.getAnimations().length) {
          el.setAttribute('data-cd-heal', r + g + b < 90 ? 'a' : 'b');
          var log = window._cdHealLog = window._cdHealLog || [];
          if (log.length < 50) log.push(el.tagName + '.' + String(el.className).split(' ').slice(0, 3).join('.') + ' rgb(' + r + ',' + g + ',' + b + ') ' + Math.round(rc.width) + 'x' + Math.round(rc.height));
        }
        break;
      }
    }
  }
  // Erst nach dem Anwenden des Sheets und gedrosselt: waehrend des Ladens ist noch alles grau.
  function scheduleHeal() {
    if (window._cdHealPending) return;
    window._cdHealPending = true;
    setTimeout(function () { idle(function () { window._cdHealPending = false; try { healGrey(); } catch (e) {} }, 1000); }, 3000);
  }

  // ---------- Modern: orange SVGs recoloren ----------

  // Generation statt Boolean: clearRecolor zaehlt hoch und entwertet damit auch die Marke
  // an Icons, die beim letzten Lauf nicht orange waren. Mit dem Boolean blieb so ein Icon
  // nach einem Stilwechsel fuer immer ungeprueft, weil clearRecolor nur Elemente mit
  // data-cd-recolored zuruecksetzte.
  // Am window statt in der Closure, aus demselben Grund wie window._cdTheme im Observer:
  // seit der Preload den Controller einsetzt, laeuft er regulaer zweimal, und der Observer
  // der ersten Instanz muss dieselbe Generation sehen wie das clearRecolor der zweiten.
  if (typeof window._cdRecolorGen !== 'number') window._cdRecolorGen = 1;

  function recolorEl(el) {
    if (el._cdDone === window._cdRecolorGen) return;
    try {
      var cur = window._cdTheme || st;
      var cs = getComputedStyle(el), mid = (cur.accent && cur.accent.mid) || '#E8524F';
      var f = parseRGB(cs.fill);
      var s = parseRGB(cs.stroke);
      if ((f && isOrange(f)) || (s && isOrange(s))) {
        if (f && isOrange(f)) el.style.fill = mid;
        if (s && isOrange(s)) el.style.stroke = mid;
        // Merken, damit der naechste Themewechsel die Inline-Farbe wieder loswird.
        el.setAttribute('data-cd-recolored', '');
      }
      el._cdDone = window._cdRecolorGen;
    } catch (e) {}
  }

  // Der Recolor schreibt fill/stroke inline und markiert das Element als erledigt. Ohne
  // Ruecknahme behaelt ein Brand-Icon beim Themewechsel die alte Farbe: gemessen blieb der
  // Stern im Greeting nach OLED -> Mitternachtsblau rot, obwohl der Akzent blau ist.
  function clearRecolor() {
    window._cdRecolorGen++;
    var done = document.querySelectorAll('[data-cd-recolored]');
    for (var i = 0; i < done.length; i++) {
      done[i].style.removeProperty('fill');
      done[i].style.removeProperty('stroke');
      done[i].removeAttribute('data-cd-recolored');
    }
  }
  function recolorSVGs(root) {
    if ((window._cdTheme || st).design !== 'modern' || !root || root.nodeType !== 1) return;
    var svgs = (root.tagName === 'svg' || root.tagName === 'SVG') ? [root] : root.querySelectorAll('svg');
    for (var i = 0; i < svgs.length; i++) {
      recolorEl(svgs[i]);
      var ch = svgs[i].querySelectorAll('*');
      for (var j = 0; j < ch.length; j++) recolorEl(ch[j]);
    }
  }

  // ---------- Anwenden / Umschalten ----------

  function idle(cb, ms) {
    return requestIdleCallback(cb, { timeout: ms });
  }
  // buildVarsCSS MUSS synchron laufen: gemessen kostet der Scan nur ~3ms, aber deferred
  // erscheint das Umfaerbe-Sheet erst ~1.5s nach dem Paint -> sichtbares Nachladen (Regression).
  // Nur recolorSVGs bleibt deferred (minderprioritaer: claude.ai hat praktisch keine
  // hardcoded-orange SVGs, gemessen orangeFound=0) und nur im Modern-Dark/OLED-Fall.
  function deferHeavy() {
    if ((window._cdTheme || st).design !== 'modern') return;
    idle(function () { recolorSVGs(document.body); }, 200);
  }

  // Eigene Ebene fuer den animierten Regen. Sie traegt nur das Muster und wird per
  // transform bewegt, damit die Animation im Compositor bleibt. Ohne Animation gibt es sie
  // nicht, dann malt der body das Muster wie bei OLED und Mitternachtsblau.
  // Rueckgabe: steht die Ebene? Das Attribut data-cd-rain="on" schaltet im statischen Sheet
  // das Muster auf dem body ab und erwartet dafuer diese Ebene. Ohne body gibt es sie noch
  // nicht, dann muss "off" gelten, sonst bleibt der Hintergrund leer (beim Kaltstart sichtbar).
  function ensureRain(an) {
    var el = document.getElementById('cd-rain');
    if (!an) { if (el) el.remove(); return false; }
    if (el) return true;
    if (!document.body) return false;
    el = document.createElement('div');
    el.id = 'cd-rain';
    el.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el);
    return true;
  }

  function applyAll() {
    applyAttrs();
    setSheet('cd-theme-static', buildStaticCSS());
    buildVarsCSS();
    tagComposer();
    updateModalFlag();
    deferHeavy();
    scheduleHeal();
  }

  function setTheme(next) {
    var changed = !next || !window._cdTheme || JSON.stringify(next) !== JSON.stringify(window._cdTheme);
    if (next && typeof next === 'object') {
      st = next;
      window._cdTheme = next;
    }
    if (changed) clearRecolor();
    applyAll();
  }

  function startObserver() {
    if (window._cdThemeObs) return;
    var pending = false;
    // SVG-Recolor (getComputedStyle, teuer) NICHT synchron im Mutations-Callback ausfuehren,
    // sonst Dauer-Recalc-Sturm waehrend ein Tab laedt. Stattdessen neue Subtrees sammeln und
    // gedrosselt im Idle abarbeiten. recolorEl ist via _cdDone idempotent.
    var svgRoots = [], svgScheduled = false;
    function flushSVG() {
      svgScheduled = false;
      var batch = svgRoots; svgRoots = [];
      for (var i = 0; i < batch.length; i++) {
        if (batch[i].isConnected) recolorSVGs(batch[i]);
      }
    }
    var ob = new MutationObserver(function (muts) {
      // Bewusst window._cdTheme statt der Closure-Variable st: wird das Skript nach einer
      // Navigation erneut injiziert, haelt der Guard in init() zwar die zweite Instanz auf,
      // aber DIESER Observer gehoert weiter zur ersten und sein st bleibt auf dem Stand von
      // damals stehen. Gemessen an der Regen-Ebene, die ein alter Observer nach dem
      // Themewechsel sofort wieder einhaengte. Dasselbe galt latent fuer das Sheet, das er
      // mit dem alten Theme wiederherstellte.
      var cur = window._cdTheme || st;
      var wantSVG = (cur.design === 'modern');
      var wantVars = (!!surfaceMap(cur.mode) || wantSVG);
      var sheetsAdded = false;
      if (wantSVG || wantVars) {
        for (var i = 0; i < muts.length; i++) {
          var added = muts[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            var n = added[j];
            if (n.nodeType !== 1) continue;
            if (wantSVG) {
              if (n.tagName === 'svg' || n.tagName === 'SVG') svgRoots.push(n);
              else if (n.querySelector && n.querySelector('svg')) svgRoots.push(n);
            }
            // claude.ai laedt CSS-Bundles lazy nach dom-ready nach. Neues STYLE/LINK ->
            // Variablen-Remap nachziehen, statt bis window.load zu warten (Kaltstart-Nachladen).
            if (wantVars && (n.tagName === 'STYLE' || n.tagName === 'LINK')) sheetsAdded = true;
          }
        }
        if (wantSVG && svgRoots.length && !svgScheduled) { svgScheduled = true; idle(flushSVG, 500); }
        // buildVarsCSS ist ueber styleSheets.length gecacht, rescant also nur bei echtem Zuwachs.
        if (sheetsAdded) buildVarsCSS();
      }
      // unsere Artefakte wiederherstellen, falls claude.ai sie entfernt
      if (!document.getElementById('cd-theme-static')) setSheet('cd-theme-static', buildStaticCSS());
      // Gleiches fuer die Variablen: buildVarsCSS lief bisher nur bei neu hinzugekommenen Sheets.
      if (wantVars && !document.getElementById('cd-theme-vars')) { _varsKey = ''; buildVarsCSS(); }
      // In beide Richtungen: claude.ai baut den body beim Navigieren neu, dann fehlt die
      // Ebene; und wer das Theme oder den Schalter wechselt, soll sie wieder los sein.
      ensureRain(cur.mode === 'matrix' && cur.rain);
      // Modal-Flag direkt im Observer, NICHT im rAF: requestAnimationFrame pausiert bei
      // verdecktem/unsichtbarem Fenster, dann bliebe das Sternenfeld-Ausblenden aus. Der
      // MutationObserver laeuft dagegen auch dann. Frueher hielt die CSS-:has()-Regel das
      // immer, jetzt uebernimmt das dieser Aufruf. Billig: ein querySelector pro Batch.
      updateModalFlag();
      if (surfaceMap(cur.mode)) scheduleHeal();
      if (pending) return;
      pending = true;
      requestAnimationFrame(function () { pending = false; tagComposer(); });
    });
    ob.observe(document.documentElement, { childList: true, subtree: true });
    window._cdThemeObs = ob;
  }

  function init() {
    // Nur die erste Instanz haelt den Zustand. Eine spaetere Injektion reicht ihn an deren Setter
    // weiter. Mit eigenem Setter aenderte sie nur ihr eigenes st, waehrend der Observer der ersten
    // Instanz Sheets und Variablen weiter mit dem alten Theme neu schrieb.
    if (window._cdThemeCtl && window._cdSetTheme) { window._cdSetTheme(st); return; }
    window._cdThemeCtl = true;
    window._cdSetTheme = setTheme;
    applyAll();
    startObserver();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
    // Sheets so frueh wie moeglich statt erst bei DOMContentLoaded: der Variablen-Scan
    // braucht nur document.styleSheets, nicht das fertige DOM. Wartet man, stehen die
    // Flaechen so lange in claude.ais Grau und das Spark-Logo auf dessen Orange (6x
    // gedrosselt gemessen: Seite ab 745ms sichtbar, Scan erst bei 2427ms). Sicher, weil
    // ensureRain und recolorSVGs ohne body aussteigen und setSheet ohne head auskommt.
    // Das statische Sheet nur einmal bauen, nur der Scan wiederholt sich; er hoert auf,
    // sobald claude.ais Palette lesbar war, spaetestens bei DOMContentLoaded.
    var einmal = false, runden = 0;
    var frueh = setInterval(function () {
      try {
        if (!document.documentElement) return;
        if (++runden > 100) { clearInterval(frueh); return; }
        // applyAttrs bei JEDEM Durchlauf: es legt auch die Regen-Ebene an, und die braucht
        // document.body. Beim ersten Durchlauf gibt es den noch nicht, ein einmaliger Aufruf
        // liesse die Ebene also bis DOMContentLoaded fehlen. Das statische Sheet dagegen nur
        // einmal bauen, der String kostet. applyAttrs ist idempotent und billig.
        applyAttrs();
        if (!einmal) { setSheet('cd-theme-static', buildStaticCSS()); einmal = true; }
        buildVarsCSS();
        // Auch der Composer-Ring haengt an einer Klasse, die erst JS setzt. Ohne das hier
        // bekommt die Eingabekarte ihren Rand erst bei DOMContentLoaded. Billig und
        // gefahrlos: findet der Selektor nichts, tut die Funktion nichts.
        tagComposer();
        var v = document.getElementById('cd-theme-vars');
        if (v && v.textContent.indexOf('--cds-') >= 0) clearInterval(frueh);
      } catch (e) { clearInterval(frueh); }
    }, 40);
    document.addEventListener('DOMContentLoaded', function () { clearInterval(frueh); });
  } else init();
})();
