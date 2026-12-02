// Application principale : carte Leaflet, couches PMR, itinéraires.
/* global L */
import { Router } from './router.js?v=202612022330';
import { isOpen } from './hours.js?v=202612022330';
import { t, loc, getLang, setLang, applyStatic } from './i18n.js?v=202612022330';

const CENTER = [43.7395, 7.4235];
const WHEELCHAIR_SPEED = 55; // m/min (≈ 3,3 km/h, prudent en terrain urbain)
const ELEVATOR_TIME = 1.5;   // min par ascenseur (attente + trajet)

const CATEGORIES = [
  { id: 'elevator', color: 'var(--c-elevator)', hex: '#0b63ce', glyph: '⇅', on: true },
  { id: 'entrance', color: 'var(--c-entrance)', hex: '#334155', glyph: '🚉', on: true },
  { id: 'escalator', color: 'var(--c-escalator)', hex: '#6d28d9', glyph: '↗', on: true, line: true },
  { id: 'ramp', color: 'var(--c-ramp)', hex: '#146c2e', glyph: '⟋', on: true, line: true },
  { id: 'steps', color: 'var(--c-steps)', hex: '#c2261b', glyph: '⚠', on: true, line: true, dashed: true },
  { id: 'toilets', color: 'var(--c-toilets)', hex: '#0e7490', glyph: 'WC', on: true },
  { id: 'parking', color: 'var(--c-parking)', hex: '#1d4ed8', glyph: 'P', on: true },
  { id: 'kerb', color: 'var(--c-kerb)', hex: '#a16207', glyph: '', on: false, small: true },
];

const state = {
  router: null,
  network: null,
  pois: null,
  itineraries: null,
  layers: {},
  from: null,       // {lat, lon, label}
  to: null,
  via: [],
  activeTrip: null, // id du trajet de référence sélectionné
  reversed: false,  // trajets de référence parcourus dans le sens retour (depuis la destination)
  picking: null,    // 'from' | 'to' | null
  lastResult: null,
  activeStep: null,    // index de l'étape mise en évidence sur la carte
  photos: new Map(),   // "node/123" → [{ src, thumb, caption, status }]
  galleries: [],       // listes de photos ouvertes dans la visionneuse (index = data-gallery)
};

// ?verif=photos : affiche aussi les photos non validées et leur rapprochement sur la carte
const VERIFY_PHOTOS = new URLSearchParams(location.search).get('verif') === 'photos';

const $ = (id) => document.getElementById(id);
/** Locale des dates et nombres : anglais britannique pour l'interface anglaise. */
const dateLocale = () => (getLang() === 'en' ? 'en-GB' : 'fr-FR');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function store(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } }
function recall(key) { try { return localStorage.getItem(key); } catch { return null; } }

// ---------------------------------------------------------------- Carte
const MAX_ZOOM = 21; // au-delà de 19, les tuiles OSM sont agrandies : utile pour séparer les marqueurs proches
const map = L.map('map', { zoomControl: true, minZoom: 13, maxZoom: MAX_ZOOM }).setView(CENTER, 15);
const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: MAX_ZOOM,
  maxNativeZoom: 19,
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);

// Garde les info-bulles dans la carte (elles débordaient de l'écran près des bords sur mobile)
function keepTooltipInside(tooltip) {
  const el = tooltip.getElement();
  if (!el) return;
  el.style.marginLeft = '';
  el.classList.remove('shifted');
  const box = map.getContainer().getBoundingClientRect();
  const r = el.getBoundingClientRect();
  let dx = 0;
  if (r.left < box.left + 8) dx = box.left + 8 - r.left;
  else if (r.right > box.right - 8) dx = box.right - 8 - r.right;
  if (dx) {
    el.style.marginLeft = `${dx}px`;
    el.classList.add('shifted');
  }
}
map.on('tooltipopen', (e) => requestAnimationFrame(() => keepTooltipInside(e.tooltip)));
map.on('zoomend moveend', () => {
  map.eachLayer((layer) => { const tt = layer.getTooltip?.(); if (tt && tt.isOpen()) keepTooltipInside(tt); });
});

const routeLayer = L.layerGroup().addTo(map);
const stepLayer = L.layerGroup().addTo(map); // étape de la feuille de route mise en évidence
const markerLayer = L.layerGroup().addTo(map);

// Les marqueurs ponctuels (toutes catégories) sont regroupés quand ils se chevauchent.
// Un clic sur un groupe zoome dessus ; au zoom maximal, le groupe s'ouvre en éventail.
const poiCluster = L.markerClusterGroup({
  maxClusterRadius: (z) => (z >= 19 ? 18 : z >= 17 ? 30 : 45),
  spiderfyOnMaxZoom: true,
  showCoverageOnHover: false,
  spiderfyDistanceMultiplier: 1.6,
  iconCreateFunction(cluster) {
    const counts = {};
    for (const m of cluster.getAllChildMarkers()) counts[m.options.category] = (counts[m.options.category] || 0) + 1;
    const top = CATEGORIES.find((c) => counts[c.id]);
    const n = cluster.getChildCount();
    return L.divIcon({
      className: '',
      html: `<span class="poi-cluster"><span class="poi-icon" style="background:${top.hex}" aria-hidden="true">${top.glyph}</span><span class="poi-cluster-count">${n}</span></span>`,
      iconSize: [44, 32],
      iconAnchor: [15, 16],
    });
  },
}).addTo(map);

function pinIcon(cls, text) {
  return L.divIcon({ className: '', html: `<span class="pin ${cls}">${esc(text)}</span>`, iconSize: [34, 34], iconAnchor: [17, 17] });
}

function poiIcon(cat, dim) {
  return L.divIcon({
    className: '',
    html: `<span class="poi-icon${dim ? ' dim' : ''}" style="background:${cat.hex}" aria-hidden="true">${cat.glyph}</span>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
    popupAnchor: [0, -14],
  });
}

// ---------------------------------------------------------------- Fiches (popups)
function wheelchairText(v) {
  if (v === 'yes' || v === 'designated') return t('wc_yes');
  if (v === 'limited') return t('wc_limited');
  if (v === 'no') return t('wc_no');
  return t('wc_unknown');
}

function hoursBadge(oh) {
  if (!oh) return `<span class="badge unknown">${esc(t('hoursUnknown'))}</span>`;
  const o = isOpen(oh, new Date());
  const cls = o === true ? 'open' : o === false ? 'closed' : 'unknown';
  const label = o === true ? t('open') : o === false ? t('closed') : t('hoursUnknown');
  return `${esc(oh)} <span class="badge ${cls}">${esc(label)}</span>`;
}

function photoUrl(p) {
  if (p.image && /^https?:\/\//.test(p.image)) {
    const m = p.image.match(/commons\.wikimedia\.org\/wiki\/(File:[^?#]+)/);
    if (m) return `https://commons.wikimedia.org/wiki/Special:FilePath/${m[1].replace(/^File:/, '')}?width=320`;
    if (/\.(jpe?g|png|webp)$/i.test(p.image)) return p.image;
  }
  if (p.wikimedia_commons && p.wikimedia_commons.startsWith('File:')) {
    return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(p.wikimedia_commons.slice(5))}?width=320`;
  }
  return null;
}

// ---------------------------------------------------------------- Photos (data/photos.json)
function indexPhotos(db) {
  state.photos = new Map();
  for (const ph of db.photos || []) {
    if (!ph.osm) continue;
    if (ph.status !== 'ok' && !VERIFY_PHOTOS) continue; // seules les photos validées sont publiées
    const list = state.photos.get(ph.osm) || [];
    list.push({ src: ph.file, thumb: ph.thumb || ph.file, caption: ph.caption, status: ph.status });
    state.photos.set(ph.osm, list);
  }
}

/** Photos d'un ascenseur / d'une entrée, y compris celles d'un doublon de même nom à moins de 30 m. */
function photosFor(osm, props) {
  const list = [...(state.photos.get(osm) || [])];
  const feature = state.pois?.features.find((f) => f.properties.osm === osm);
  const name = props?.name ?? feature?.properties.name;
  if (name && feature && feature.geometry.type === 'Point') {
    const here = L.latLng(feature.geometry.coordinates[1], feature.geometry.coordinates[0]);
    for (const f of state.pois.features) {
      const q = f.properties;
      if (q.osm === osm || q.name !== name || f.geometry.type !== 'Point' || !state.photos.has(q.osm)) continue;
      if (here.distanceTo([f.geometry.coordinates[1], f.geometry.coordinates[0]]) < 30) list.push(...state.photos.get(q.osm));
    }
  }
  const osmPhoto = props && photoUrl(props);
  if (osmPhoto) list.push({ src: osmPhoto, thumb: osmPhoto, caption: null, status: 'ok' });
  return list;
}

function galleryHtml(photos, name, cls = 'gallery') {
  if (!photos.length) return '';
  const g = state.galleries.push({ photos, name }) - 1;
  return `<div class="${cls}">${photos.map((ph, k) => {
    const alt = loc(ph.caption) || t('photoOf', { name: name || t('elevator') });
    return `<button type="button" class="gallery-item${ph.status !== 'ok' ? ' unverified' : ''}" data-gallery="${g}" data-index="${k}" aria-label="${esc(t('openPhoto'))} – ${esc(alt)}"><img src="${esc(ph.thumb)}" alt="" loading="lazy"></button>`;
  }).join('')}</div>`;
}

function openViewer(g, k) {
  const gallery = state.galleries[g];
  if (!gallery) return;
  const dlg = $('photo-viewer');
  const show = (i) => {
    const n = gallery.photos.length;
    const idx = (i + n) % n;
    const ph = gallery.photos[idx];
    const alt = loc(ph.caption) || t('photoOf', { name: gallery.name || t('elevator') });
    $('viewer-img').src = ph.src;
    $('viewer-img').alt = alt;
    $('viewer-caption').textContent = `${loc(ph.caption) || gallery.name || ''}${n > 1 ? ` (${idx + 1}/${n})` : ''}`;
    $('viewer-prev').hidden = $('viewer-next').hidden = n < 2;
    dlg.dataset.index = idx;
  };
  dlg.dataset.gallery = g;
  show(k);
  $('viewer-prev').onclick = () => show(Number(dlg.dataset.index) - 1);
  $('viewer-next').onclick = () => show(Number(dlg.dataset.index) + 1);
  if (!dlg.open) dlg.showModal();
}

document.addEventListener('click', (e) => {
  const lvl = e.target.closest('[data-level-which]');
  if (lvl) { chooseLevel(lvl.dataset.levelWhich, lvl.dataset.levelName); return; }
  const item = e.target.closest('.gallery-item');
  if (item) openViewer(Number(item.dataset.gallery), Number(item.dataset.index));
});

function popupHtml(p) {
  const title = p.name || p.description || t(`cat_${p.category}`);
  const rows = [];
  // horaires inconnus : pas de ligne « Horaires » dans la fiche
  if (p.opening_hours) rows.push([t('hours'), hoursBadge(p.opening_hours)]);
  if (p.category === 'elevator') rows.push([t('status'), esc(t('statusNoLive'))]);
  const wc = p.category === 'toilets' ? (p.wheelchair || p['toilets:wheelchair']) : p.wheelchair;
  if (p.category !== 'steps' || wc) rows.push([t('wheelchair'), esc(wheelchairText(wc))]);
  if (p.level) rows.push([t('level'), esc(p.level)]);
  if (p.step_count) rows.push([t('stepCount'), esc(p.step_count)]);
  if (p.incline) rows.push([t('incline'), esc(p.incline)]);
  if (p['capacity:disabled']) rows.push([t('capacityDisabled'), esc(p['capacity:disabled'])]);
  if (p.category === 'elevator') rows.push([t('routable'), esc(p.routable ? t('yes') : t('no'))]);
  if (p.category === 'entrance') rows.push([t('stepFree'), esc(p.stepFree ? t('yes') : t('stepFreeNo'))]);
  const photos = photosFor(p.osm, p);
  return `<h4>${esc(title)}</h4>
    <div class="muted">${esc(t(`cat_${p.category}`))}</div>
    <dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
    ${p.category === 'elevator' && !p.routable ? `<p class="muted">${esc(t('notRoutable'))}</p>` : ''}
    ${p.note ? `<p class="elev-note">${esc(loc(p.note))}</p>` : ''}
    ${p['wheelchair:description'] ? `<p>${esc(p['wheelchair:description'])}</p>` : ''}
    ${galleryHtml(photos, title)}
    ${p.correction
    ? `<p class="muted">${esc(t('fieldAdded'))}</p>`
    : `<p><a href="https://www.openstreetmap.org/${esc(p.osm)}" target="_blank" rel="noopener">${esc(t('editOsm'))}</a></p>`}`;
}

/**
 * Ascenseurs absents d'OSM, déclarés dans data/corrections.json (addLinks de type « elevator ») :
 * ajoutés à la couche Ascenseurs, sauf si l'ascenseur OSM de référence (osmRef) y figure déjà :
 * celui-ci reçoit alors le nom et la note de la correction s'il n'en a pas.
 */
function addCorrectionPois(pois, corrections) {
  for (const link of corrections?.addLinks || []) {
    if (link.type !== 'elevator') continue;
    const ref = pois.features.find((f) => f.properties.category === 'elevator' && f.properties.osm === link.osmRef);
    if (ref) {
      ref.properties.name ??= link.name || null;
      if (link.note) ref.properties.note = link.note;
      continue;
    }
    const ends = [link.from, link.to].filter((p) => p.lat !== undefined);
    if (!ends.length) continue;
    const lat = ends.reduce((s, p) => s + p.lat, 0) / ends.length;
    const lon = ends.reduce((s, p) => s + p.lon, 0) / ends.length;
    pois.features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: {
        category: 'elevator', osm: link.osmRef || null, name: link.name || null, wheelchair: link.wheelchair || 'yes',
        opening_hours: link.opening_hours || null, level: link.level || null, note: link.note || null, routable: true, correction: true,
      },
    });
  }
}

/** Notes de terrain sur des ascenseurs OSM existants (data/corrections.json → elevatorNotes). */
function addElevatorNotes(pois, corrections) {
  for (const { osm, note } of corrections?.elevatorNotes || []) {
    const f = pois.features.find((x) => x.properties.category === 'elevator' && x.properties.osm === osm);
    if (f) f.properties.note = note;
  }
}

/**
 * Voies avec des marches que OSM ne signale pas (data/corrections.json → stepsWays) :
 * ajoutées à la couche Escaliers, avec le tracé de la voie pris dans le réseau piéton.
 */
function addStepsWays(pois, network, corrections) {
  for (const sw of corrections?.stepsWays || []) {
    const id = Number(String(sw.osm).replace('way/', ''));
    const E = network.edges;
    const segs = [];
    for (let e = 0; e < E.length / 5; e++) if (network.ways[E[5 * e + 4]]?.id === id) segs.push([E[5 * e], E[5 * e + 1]]);
    if (!segs.length) continue;
    // remet les tronçons bout à bout, en partant d'une extrémité
    const deg = new Map();
    for (const [a, b] of segs) { deg.set(a, (deg.get(a) || 0) + 1); deg.set(b, (deg.get(b) || 0) + 1); }
    let cur = [...deg].find(([, d]) => d === 1)?.[0] ?? segs[0][0];
    const path = [cur];
    const left = segs.slice();
    while (left.length) {
      const i = left.findIndex(([a, b]) => a === cur || b === cur);
      if (i < 0) break;
      const [a, b] = left.splice(i, 1)[0];
      cur = a === cur ? b : a;
      path.push(cur);
    }
    pois.features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: path.map((n) => [network.nodes[2 * n + 1], network.nodes[2 * n]]) },
      properties: { category: 'steps', osm: sw.osm, name: sw.name || null, note: sw.note || null, wheelchair: 'no' },
    });
  }
}

// ---------------------------------------------------------------- Couches
function buildLayers() {
  for (const cat of CATEGORIES) {
    const group = L.layerGroup();
    const feats = state.pois.features.filter((f) => f.properties.category === cat.id);
    for (const f of feats) {
      const p = f.properties;
      let layer;
      if (f.geometry.type === 'LineString') {
        const latlngs = f.geometry.coordinates.map(([x, y]) => [y, x]);
        layer = L.polyline(latlngs, { color: cat.hex, weight: 4, opacity: 0.75, dashArray: cat.dashed ? '5 5' : null });
      } else {
        const [x, y] = f.geometry.coordinates;
        if (cat.small) layer = L.circleMarker([y, x], { radius: 5, color: '#fff', weight: 2, fillColor: cat.hex, fillOpacity: 1 });
        else {
          layer = L.marker([y, x], {
            category: cat.id,
            icon: poiIcon(cat, (cat.id === 'elevator' && !p.routable) || (cat.id === 'entrance' && !p.stepFree)),
            title: p.name || t(`cat_${cat.id}`),
            alt: p.name || t(`cat_${cat.id}`),
            keyboard: true,
            zIndexOffset: cat.id === 'entrance' ? 600 : cat.id === 'elevator' ? 500 : 0,
          });
        }
      }
      layer.bindPopup(() => popupHtml(p), { maxWidth: 300 });
      group.addLayer(layer);
    }
    const saved = recall(`layer:${cat.id}`);
    const on = saved === null ? cat.on : saved === '1';
    const clustered = !cat.line && !cat.small;
    state.layers[cat.id] = { group, count: feats.length, on, clustered };
    showLayer(state.layers[cat.id], on);
  }
  renderLayerList();
}

function showLayer(l, on) {
  if (l.clustered) {
    if (on) poiCluster.addLayers(l.group.getLayers()); else poiCluster.removeLayers(l.group.getLayers());
  } else if (on) l.group.addTo(map);
  else map.removeLayer(l.group);
}

function renderLayerList() {
  const list = $('layer-list');
  list.innerHTML = '';
  for (const cat of CATEGORIES) {
    const l = state.layers[cat.id];
    if (!l) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'layer-btn';
    btn.setAttribute('aria-pressed', String(l.on));
    const sym = cat.line
      ? `<span class="legend-line${cat.dashed ? ' dashed' : ''}" style="border-color:${cat.hex}"></span>`
      : `<span class="poi-icon legend-icon" style="background:${cat.hex}">${cat.glyph}</span>`;
    btn.innerHTML = `<span class="check-mark" aria-hidden="true">${l.on ? '✓' : ''}</span>${sym}<span>${esc(t(`cat_${cat.id}`))}</span><span class="count">${l.count}</span>`;
    btn.addEventListener('click', () => {
      l.on = !l.on;
      showLayer(l, l.on);
      store(`layer:${cat.id}`, l.on ? '1' : '0');
      renderLayerList();
      list.querySelectorAll('.layer-btn')[CATEGORIES.indexOf(cat)]?.focus();
    });
    list.appendChild(btn);
  }
}

// ---------------------------------------------------------------- Trajets de référence
function destinationPoint(key) {
  const d = state.itineraries.destinations[key];
  return d ? { lat: d.lat, lon: d.lon, label: d.name, snapWays: d.snapWays } : null;
}

/** Nom affiché d'un trajet de référence, selon le sens choisi (aller vers la destination, ou retour). */
function tripName(it) {
  if (!state.reversed) return loc(it.name);
  if (it.nameReverse) return loc(it.nameReverse);
  const dest = typeof it.to === 'string' ? state.itineraries.destinations[it.to]?.name : it.to.label;
  return `${loc(dest)} → ${loc(it.from.label)}`;
}

function renderTrips() {
  const list = $('trip-list');
  list.innerHTML = '';
  $('trips-title').textContent = t(state.reversed ? 'referenceTripsBack' : 'referenceTrips');
  $('dir-to').setAttribute('aria-pressed', String(!state.reversed));
  $('dir-from').setAttribute('aria-pressed', String(state.reversed));
  if (!state.itineraries) return;
  state.itineraries.itineraries.forEach((it, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'trip-btn';
    btn.setAttribute('aria-pressed', String(state.activeTrip === it.id));
    btn.innerHTML = `<span class="trip-num" aria-hidden="true">${i + 1}</span><span>${esc(tripName(it))}</span>`;
    btn.addEventListener('click', () => selectTrip(it));
    list.appendChild(btn);
  });
}

function selectTrip(it) {
  state.activeTrip = it.id;
  const from = { ...it.from };
  const to = typeof it.to === 'string' ? destinationPoint(it.to) : { ...it.to };
  const via = (it.via || []).map((v) => ({ ...v }));
  // sens retour : mêmes points de passage, dans l'ordre inverse
  state.from = state.reversed ? to : from;
  state.to = state.reversed ? from : to;
  state.via = state.reversed ? via.reverse() : via;
  renderTrips();
  renderEndpoints();
  calculate();
}

/** Choisit le sens des trajets de référence ; recalcule le trajet sélectionné dans ce sens. */
function setDirection(reversed) {
  if (state.reversed === reversed) return;
  state.reversed = reversed;
  const trip = state.itineraries?.itineraries.find((x) => x.id === state.activeTrip);
  if (trip) selectTrip(trip);
  else renderTrips();
}

/** Échange départ et arrivée (et inverse l'ordre des points de passage). */
function swapEndpoints() {
  if (!state.from && !state.to) return;
  [state.from, state.to] = [state.to, state.from];
  state.via.reverse();
  if (state.activeTrip) state.reversed = !state.reversed;
  renderTrips();
  renderEndpoints();
  if (state.from && state.to) calculate();
  else {
    routeLayer.clearLayers();
    document.getElementById('map').classList.remove('has-route');
    $('result').innerHTML = '';
    state.lastResult = null;
  }
}

// ---------------------------------------------------------------- Départ / arrivée
function pointLabel(p) {
  if (!p) return t('notSet');
  if (p.label) return `${loc(p.label)}${p.street ? `, ${p.street}` : ''}`;
  if (p.street) return `${t('mapPoint')}, ${p.street}`;
  return `${t('mapPoint')} (${p.lat.toFixed(5)}, ${p.lon.toFixed(5)})`;
}

function renderEndpoints() {
  $('from-value').textContent = pointLabel(state.from);
  $('to-value').textContent = pointLabel(state.to);
  markerLayer.clearLayers();
  if (state.from) {
    L.marker([state.from.lat, state.from.lon], { icon: pinIcon('pin-a', 'A'), draggable: true, title: t('startMarker'), zIndexOffset: 3000 })
      .on('dragend', (e) => { const ll = e.target.getLatLng(); setPoint('from', ll.lat, ll.lng); })
      .addTo(markerLayer);
  }
  if (state.to) {
    L.marker([state.to.lat, state.to.lon], { icon: pinIcon('pin-b', 'B'), draggable: true, title: t('endMarker'), zIndexOffset: 3000 })
      .on('dragend', (e) => { const ll = e.target.getLatLng(); setPoint('to', ll.lat, ll.lng); })
      .addTo(markerLayer);
  }
  state.via.forEach((v, i) => {
    // les passages par un ascenseur ou une entrée sont mis en évidence par drawRoute
    if (v.elevator !== undefined || v.entrance !== undefined) return;
    const r = state.router?.resolve(v);
    if (!r) return;
    L.marker([r.lat, r.lon], { icon: pinIcon('pin-v', String(i + 1)), title: `${t('viaMarker')} ${i + 1} – ${loc(v.label)}`, zIndexOffset: 900 })
      .bindTooltip(loc(v.label) || `${t('viaMarker')} ${i + 1}`)
      .addTo(markerLayer);
  });
}

function setPoint(which, lat, lon, label = null) {
  state[which] = { lat, lon, label };
  state.activeTrip = null;
  state.via = [];
  renderTrips();
  renderEndpoints();
  if (state.from && state.to) calculate();
}

function startPicking(which) {
  state.picking = state.picking === which ? null : which;
  document.body.classList.toggle('picking', !!state.picking);
  $('pick-from').setAttribute('aria-pressed', String(state.picking === 'from'));
  $('pick-to').setAttribute('aria-pressed', String(state.picking === 'to'));
  const hint = $('pick-hint');
  hint.hidden = !state.picking;
  hint.textContent = state.picking === 'from' ? t('pickFromHint') : state.picking === 'to' ? t('pickToHint') : '';
  if (state.picking && window.matchMedia('(max-width: 760px)').matches) setPanelCollapsed(true);
}

map.on('click', (e) => {
  if (!state.picking) return;
  const which = state.picking;
  startPicking(null);
  setPanelCollapsed(false);
  setPoint(which, e.latlng.lat, e.latlng.lng);
});

// ---------------------------------------------------------------- Calcul
function options(extra = {}) {
  const dateVal = $('opt-date').value;
  return {
    avoidSteep: $('opt-steep').checked,
    respectHours: $('opt-hours').checked,
    date: dateVal ? new Date(dateVal) : new Date(),
    ...extra,
  };
}

function fmtDist(m) {
  return m >= 1000 ? t('km', { n: (m / 1000).toLocaleString(dateLocale(), { maximumFractionDigits: 1 }) }) : t('meters', { n: Math.round(m) });
}

/**
 * Point libre (GPS, clic, lien) au-dessus de rues superposées : propose le choix de la rue et, par défaut,
 * retient la plus proche. Les trajets de référence et les destinations définies ne sont pas concernés.
 */
function resolveLevels(p) {
  if (!p || p.elevator !== undefined || p.entrance !== undefined) return;
  if (p.levelChoices === undefined) {
    p.levelChoices = p.snapWays && !p.street ? [] : state.router.levelChoices(p.lat, p.lon, options());
    if (p.levelChoices.length && !p.snapWays) {
      const wanted = p.levelChoices.find((c) => c.name === p.street) || p.levelChoices[0];
      p.street = wanted.name;
      p.snapWays = wanted.ways;
    }
  }
}

function chooseLevel(which, name) {
  const p = state[which];
  const c = p?.levelChoices?.find((x) => x.name === name);
  if (!c) return;
  p.street = c.name;
  p.snapWays = c.ways;
  renderEndpoints();
  calculate();
}

function levelChoiceHtml(which) {
  const p = state[which];
  if (!p?.levelChoices?.length) return '';
  return `<div class="level-choice" role="group" aria-label="${esc(t(which === 'from' ? 'levelFrom' : 'levelTo'))}">
    <p>${esc(t('levelIntro'))} <strong>${esc(t(which === 'from' ? 'levelFrom' : 'levelTo'))}</strong></p>
    <div class="level-buttons">${p.levelChoices.map((c) => `<button type="button" class="btn btn-small" data-level-which="${which}" data-level-name="${esc(c.name)}" aria-pressed="${c.name === p.street}">${esc(c.name)}</button>`).join('')}</div>
  </div>`;
}

function calculate() {
  if (!state.router || !state.from || !state.to) return;
  resolveLevels(state.from);
  resolveLevels(state.to);
  $('from-value').textContent = pointLabel(state.from);
  $('to-value').textContent = pointLabel(state.to);
  const res = state.router.route({ from: state.from, via: state.via, to: state.to, options: options() });
  state.lastResult = res;
  let walk = null;
  if ($('opt-walk').checked) {
    walk = state.router.route({ from: state.from, via: [], to: state.to, options: options({ wheelchair: false, avoidSteep: false, respectHours: false }) });
  }
  drawRoute(res, walk);
  renderResult(res, walk);
  // amène le résultat (distance, feuille de route) à l'écran dans le panneau
  const box = $('result');
  if (box.offsetParent) {
    const body = box.closest('.panel-body');
    body.scrollTo({ top: box.offsetTop - body.offsetTop - 8, behavior: 'smooth' });
  }
}

/** Étapes remarquables du trajet (ascenseurs, entrées de gare), numérotées dans l'ordre. */
function routeStops(res) {
  return res.steps.filter((s) => (s.type === 'elevator' || s.type === 'entrance' || s.type === 'ferry') && s.lat !== undefined);
}

/** Regroupe les étapes consécutives distantes de moins de 25 m (ex. entrée de gare + ascenseur). */
function groupStops(stops) {
  const groups = [];
  stops.forEach((s, k) => {
    const g = groups[groups.length - 1];
    const prev = g && g[g.length - 1].stop;
    if (prev && L.latLng(prev.lat, prev.lon).distanceTo([s.lat, s.lon]) < 25) g.push({ stop: s, n: k + 1 });
    else groups.push([{ stop: s, n: k + 1 }]);
  });
  return groups;
}

// pastille du bateau-bus sur la carte (ce n'est pas une couche de points d'intérêt)
const FERRY_ICON = { hex: '#0a1f3c', glyph: '⛴' };

function stopIcon(group) {
  const html = group.map(({ stop, n }) => {
    const cat = stop.type === 'ferry' ? FERRY_ICON : CATEGORIES.find((c) => c.id === stop.type);
    return `<span class="route-stop"><span class="poi-icon" style="background:${cat.hex}" aria-hidden="true">${cat.glyph}</span><span class="route-stop-num">${n}</span></span>`;
  }).join('');
  const w = 44 * group.length;
  return L.divIcon({ className: '', html: `<span class="route-stops">${html}</span>`, iconSize: [w, 40], iconAnchor: [w / 2, 20] });
}

function drawRoute(res, walk) {
  routeLayer.clearLayers();
  stepLayer.clearLayers();
  state.activeStep = null;
  document.getElementById('map').classList.toggle('has-route', !!res.ok);
  if (walk && walk.ok) {
    L.polyline(walk.coords, { color: '#6b7280', weight: 5, opacity: 0.8, dashArray: '2 10', lineCap: 'round', className: 'route-line' }).addTo(routeLayer);
  }
  if (!res.ok) return;
  L.polyline(res.coords, { color: '#ffffff', weight: 11, opacity: 0.9, className: 'route-line' }).addTo(routeLayer);
  const line = L.polyline(res.coords, { color: '#0b63ce', weight: 7, opacity: 0.95, className: 'route-line' }).addTo(routeLayer);
  for (const group of groupStops(routeStops(res))) {
    const label = group.map(({ stop, n }) => `${n}. ${stepText(stop)}`).join(' — ');
    const { lat, lon } = group[0].stop;
    L.marker([lat, lon], { icon: stopIcon(group), title: label, alt: label, zIndexOffset: 2000, keyboard: true })
      .bindTooltip(group.map(({ stop, n }) => `${n}. ${esc(stepText(stop))}${stop.note ? `<br><em>${esc(loc(stop.note))}</em>` : ''}`).join('<br>'), { direction: 'top', offset: [0, -18] })
      .addTo(routeLayer);
  }
  map.fitBounds(line.getBounds(), { padding: [40, 40], maxZoom: 18 });
}

/** Met en évidence une étape de la feuille de route sur la carte (un second appui l'enlève). */
function highlightStep(i) {
  const res = state.lastResult;
  if (!res?.ok || !res.steps[i]) return;
  const off = state.activeStep === i;
  stepLayer.clearLayers();
  state.activeStep = off ? null : i;
  document.querySelectorAll('.route-steps > li').forEach((li) => {
    const on = Number(li.dataset.step) === state.activeStep;
    li.classList.toggle('active', on);
    li.setAttribute('aria-pressed', String(on));
  });
  if (off) return;
  const s = res.steps[i];
  if (s.coords?.length > 1) {
    // au-dessus du trajet bleu : contour sombre puis trait ambre, bien visibles même en petit
    L.polyline(s.coords, { color: '#13171c', weight: 15, opacity: 0.75, lineCap: 'round', lineJoin: 'round', className: 'route-line', interactive: false }).addTo(stepLayer);
    L.polyline(s.coords, { color: '#ffbf00', weight: 10, opacity: 1, lineCap: 'round', lineJoin: 'round', className: 'route-line', interactive: false }).addTo(stepLayer);
    L.circleMarker(s.coords[0], { radius: 7, color: '#13171c', weight: 2, fillColor: '#ffbf00', fillOpacity: 1, className: 'route-line', interactive: false }).addTo(stepLayer);
    map.fitBounds(L.latLngBounds(s.coords), { padding: [50, 50], maxZoom: 19 });
  } else if (s.lat !== undefined) {
    L.circleMarker([s.lat, s.lon], { radius: 30, color: '#13171c', weight: 11, opacity: 0.75, fill: false, className: 'route-line', interactive: false }).addTo(stepLayer);
    L.circleMarker([s.lat, s.lon], { radius: 30, color: '#ffbf00', weight: 6, fill: false, className: 'route-line step-pulse', interactive: false }).addTo(stepLayer);
    map.setView([s.lat, s.lon], Math.max(map.getZoom(), 18));
  }
}

document.addEventListener('click', (e) => {
  if (e.target.closest('.gallery-item')) return;
  const li = e.target.closest('.route-steps > li[data-step]');
  if (li) highlightStep(Number(li.dataset.step));
});
document.addEventListener('keydown', (e) => {
  const li = e.target.closest?.('.route-steps > li[data-step]');
  if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); highlightStep(Number(li.dataset.step)); }
});

function stepText(s) {
  const quote = (n) => (getLang() === 'fr' ? ` «\u00a0${n}\u00a0»` : ` “${n}”`);
  if (s.type === 'entrance') return `${t('stationEntrance')}${s.name ? quote(s.name) : ''}`;
  if (s.type === 'ferry') {
    return t('takeFerry', { name: (s.name || '').toLowerCase(), from: loc(s.fromLabel), to: loc(s.toLabel), n: s.crossingMinutes });
  }
  if (s.type === 'elevator') {
    const name = s.name ? quote(s.name) : '';
    // « multiple » signale un groupe de plusieurs ascenseurs à enchaîner (ex. parking des Pêcheurs)
    return `${t(s.multiple ? 'takeElevators' : 'takeElevator')}${name}`;
  }
  const isPath = ['footway', 'pedestrian', 'path', 'corridor', 'platform', 'crossing'].includes(s.highway);
  const name = s.name || (isPath ? t('unnamedPath') : t('unnamedRoad'));
  return `${t('walkOn')} ${name} – ${fmtDist(s.distance)}`;
}

function renderResult(res, walk) {
  const box = $('result');
  const levels = levelChoiceHtml('from') + levelChoiceHtml('to');
  if (!res.ok) {
    const msg = res.reason === 'no-network' ? t('noNetwork') : res.reason === 'unknown-point' ? t('unknownPoint') : t('noPath');
    box.innerHTML = `${levels}<p class="error">${esc(msg)}</p>${res.reason === 'no-path' && $('opt-hours').checked ? `<p class="hint">${esc(t('noPathHours'))}</p>` : ''}`;
    return;
  }
  const minutes = Math.max(1, Math.round(res.distance / WHEELCHAIR_SPEED + res.elevators.length * ELEVATOR_TIME + (res.ferryMinutes || 0)));
  const elev = res.elevators.length
    ? `<ul class="step-list">${res.elevators.map((e) => {
      const cls = e.open === true ? 'open' : e.open === false ? 'closed' : 'unknown';
      const lab = e.open === true ? t('open') : e.open === false ? t('closed') : t('hoursUnknown');
      const lvl = e.level ? ` (${t('level').toLowerCase()} ${e.level})` : '';
      return `<li>${esc((e.name || t('elevator')) + lvl)} <span class="badge ${cls}">${esc(lab)}</span>${e.opening_hours ? ` <span class="hint">${esc(e.opening_hours)}</span>` : ''}</li>`;
    }).join('')}</ul>`
    : `<p class="hint">${esc(t('noElevator'))}</p>`;
  const warns = [...res.warnings.map((w) => t(`warn_${w}`)), t('warnData')];
  const stops = routeStops(res);
  const steps = res.steps.map((s, i) => {
    const k = stops.indexOf(s);
    const num = k >= 0 ? `<span class="route-stop-num inline" aria-hidden="true">${k + 1}</span>` : '';
    const pics = s.osm ? galleryHtml(photosFor(s.osm), s.name, 'gallery gallery-small') : '';
    const cls = s.type === 'elevator' ? 'elev' : s.type === 'entrance' ? 'entr' : s.type === 'ferry' ? 'ferry' : '';
    // ligne en flex centrée : pastille bleue (::before), pastille jaune éventuelle, puis le texte
    return `<li class="${cls}" data-step="${i}" tabindex="0" role="button" aria-pressed="false" aria-label="${esc(stepText(s))}${s.note ? ` – ${esc(loc(s.note))}` : ''} – ${esc(t('showStep'))}">${num}<span class="step-body">${esc(stepText(s))}${s.note ? `<span class="step-note">${esc(loc(s.note))}</span>` : ''}${pics}</span></li>`;
  }).join('');
  box.innerHTML = `${levels}
    <div class="summary">
      <div><span class="k">${esc(t('distance'))}</span><span class="v">${esc(fmtDist(res.distance))}</span></div>
      <div><span class="k">${esc(t('duration'))}</span><span class="v">${esc(t('minutes', { n: minutes }))}</span></div>
    </div>
    <p class="route-disclaimer">${esc(t('routeDisclaimer'))}</p>
    ${walk && walk.ok ? `<p class="walk-compare">${esc(t('walkCompare', { d: fmtDist(walk.distance) }))}</p>` : ''}
    <h4>${esc(t('steps'))}</h4><p class="hint step-hint">${esc(t('stepHint'))}</p><ol class="step-list route-steps">${steps}</ol>
    <h4>${esc(t('warnings'))}</h4><ul class="warn-list">${warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
    <h4>${esc(t('elevatorsUsed'))}</h4>${elev}
    <div class="result-actions">
      <button id="print-btn" class="btn btn-primary" type="button">${esc(t('printPdf'))}</button>
      ${state.activeTrip ? '' : `<button id="copy-json" class="btn btn-small" type="button">${esc(t('copyJson'))}</button>`}
    </div>
    <p class="hint">${esc(t('printHint'))}</p>`;
  $('copy-json')?.addEventListener('click', copyItinerary);
  $('print-btn').addEventListener('click', printRoute);
}

// ---------------------------------------------------------------- Impression / export PDF
/** Lien qui rouvre ce trajet : ?trajet=<id> pour un trajet de référence, sinon ?de=lat,lon&a=lat,lon. */
function tripUrl() {
  const url = new URL(location.pathname, location.origin);
  const r5 = (x) => x.toFixed(5);
  if (state.activeTrip) {
    url.searchParams.set('trajet', state.activeTrip);
    if (state.reversed) url.searchParams.set('sens', 'retour');
  } else {
    url.searchParams.set('de', `${r5(state.from.lat)},${r5(state.from.lon)}`);
    url.searchParams.set('a', `${r5(state.to.lat)},${r5(state.to.lon)}`);
    if (state.from.street) url.searchParams.set('rd', state.from.street);
    if (state.to.street) url.searchParams.set('ra', state.to.street);
  }
  if (getLang() !== 'fr') url.searchParams.set('lang', getLang());
  return url.toString();
}

function qrSvg(text) {
  if (typeof qrcode !== 'function') return '';
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 3, margin: 0, scalable: true });
}

function fmtDateTime(d) {
  return d.toLocaleString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

function buildPrintSheet(res) {
  const trip = state.itineraries.itineraries.find((x) => x.id === state.activeTrip);
  const opt = options();
  const minutes = Math.max(1, Math.round(res.distance / WHEELCHAIR_SPEED + res.elevators.length * ELEVATOR_TIME + (res.ferryMinutes || 0)));
  const optionText = [t('printStepFree'), opt.avoidSteep ? t('avoidSteep') : null, opt.respectHours ? t('respectHours') : null]
    .filter(Boolean).join(' · ');
  $('print-head').innerHTML = `
    <p class="print-eyebrow">${esc(t('eventName'))} · ${esc(t('title'))}</p>
    <h1>${esc(trip ? tripName(trip) : t('customTrip'))}</h1>
    <p class="print-route"><span class="pin pin-a">A</span> ${esc(pointLabel(state.from))}
      <span aria-hidden="true">→</span> <span class="pin pin-b">B</span> ${esc(pointLabel(state.to))}</p>
    <div class="print-summary">
      <div><span class="k">${esc(t('distance'))}</span><span class="v">${esc(fmtDist(res.distance))}</span></div>
      <div><span class="k">${esc(t('duration'))}</span><span class="v">${esc(t('minutes', { n: minutes }))}</span></div>
      <div><span class="k">${esc(t('elevatorsUsed'))}</span><span class="v">${res.elevators.length}</span></div>
      <div><span class="k">${esc(t('departure'))}</span><span class="v small">${esc(fmtDateTime(opt.date))}</span></div>
    </div>
    <p class="print-options">${esc(optionText)}</p>
    <p class="route-disclaimer">${esc(t('routeDisclaimer'))}</p>`;

  const stops = routeStops(res);
  const steps = res.steps.map((s) => {
    const k = stops.indexOf(s);
    const num = k >= 0 ? `<span class="route-stop-num inline">${k + 1}</span> ` : '';
    let extra = '';
    if (s.type === 'elevator') {
      const lab = s.open === true ? t('open') : s.open === false ? t('closed') : t('hoursUnknown');
      extra = `${s.note ? `<div class="print-step-info">${esc(loc(s.note))}</div>` : ''}<div class="print-step-info">${s.level ? `${esc(t('level'))} ${esc(s.level)} · ` : ''}${esc(t('hours'))} : ${esc(s.opening_hours || lab)}</div>`;
    }
    if (s.type === 'ferry') {
      extra = `<div class="print-step-info">${esc(t('ferryInfo'))} · ${esc(t('hours'))} : ${esc(s.opening_hours || t('hoursUnknown'))}</div>`;
    }
    const pics = s.osm ? photosFor(s.osm).slice(0, 2) : [];
    const picHtml = pics.length
      ? `<div class="print-photos">${pics.map((ph) => `<figure><img src="${esc(ph.thumb)}" alt="">${loc(ph.caption) ? `<figcaption>${esc(loc(ph.caption))}</figcaption>` : ''}</figure>`).join('')}</div>`
      : '';
    return `<li class="${s.type === 'walk' ? '' : 'print-stop'}">${num}${esc(stepText(s))}${extra}${picHtml}</li>`;
  }).join('');
  const warns = [...res.warnings.map((w) => t(`warn_${w}`)), t('warnData')];
  const url = tripUrl();
  $('print-sheet').innerHTML = `
    <h2>${esc(t('steps'))}</h2>
    <ol class="print-steps">${steps}</ol>
    <h2>${esc(t('warnings'))}</h2>
    <ul class="print-warnings">${warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
    <footer class="print-footer">
      <div class="print-qr">${qrSvg(url)}</div>
      <div>
        <p><strong>${esc(t('printOnline'))}</strong><br><span class="print-url">${esc(url)}</span></p>
        <p>${esc(t('printFooter', { d: new Date().toLocaleDateString(dateLocale()), osm: state.network ? new Date(state.network.generated).toLocaleDateString(dateLocale()) : '' }))}</p>
      </div>
    </footer>`;
}

function waitForTiles(timeout) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); tiles.off('load', done); resolve(); };
    const timer = setTimeout(done, timeout);
    tiles.on('load', done);
  });
}

function preparePrint() {
  if (!state.lastResult?.ok) return false;
  buildPrintSheet(state.lastResult);
  document.body.classList.add('printing');
  map.invalidateSize({ pan: false });
  map.fitBounds(L.latLngBounds(state.lastResult.coords), { padding: [30, 30], maxZoom: 18, animate: false });
  return true;
}

async function printRoute() {
  if (!preparePrint()) return;
  $('status').textContent = t('printPreparing');
  await waitForTiles(3000);
  $('status').textContent = '';
  window.print();
}

function endPrint() {
  if (!document.body.classList.contains('printing')) return;
  document.body.classList.remove('printing');
  map.invalidateSize({ pan: false });
  if (state.lastResult?.ok) map.fitBounds(L.latLngBounds(state.lastResult.coords), { padding: [40, 40], maxZoom: 18, animate: false });
}

// Impression lancée depuis le menu du navigateur (Ctrl/Cmd + P) : même mise en page
window.addEventListener('beforeprint', () => { if (!document.body.classList.contains('printing')) preparePrint(); });
window.addEventListener('afterprint', endPrint);

function copyItinerary() {
  const round = (x) => +x.toFixed(5);
  const destKey = Object.entries(state.itineraries.destinations)
    .find(([, d]) => Math.abs(d.lat - state.to.lat) < 1e-6 && Math.abs(d.lon - state.to.lon) < 1e-6)?.[0];
  const block = {
    id: `trajet-${Date.now().toString(36)}`,
    name: { fr: 'Nouveau trajet → Yacht Club', en: 'New route → Yacht Club' },
    from: { lat: round(state.from.lat), lon: round(state.from.lon), label: { fr: 'Départ', en: 'Start' } },
    to: destKey || { lat: round(state.to.lat), lon: round(state.to.lon) },
  };
  const text = JSON.stringify(block, null, 2);
  const done = () => { $('status').textContent = t('copied'); setTimeout(() => { $('status').textContent = ''; }, 2500); };
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => window.prompt('JSON', text));
  else window.prompt('JSON', text);
}

function clearRoute() {
  state.from = null; state.to = destinationPoint('ycm'); state.via = []; state.activeTrip = null; state.reversed = false;
  routeLayer.clearLayers();
  document.getElementById('map').classList.remove('has-route');
  $('result').innerHTML = '';
  $('ors-result').textContent = '';
  renderTrips();
  renderEndpoints();
}

// ---------------------------------------------------------------- OpenRouteService (optionnel)
async function compareOrs() {
  const key = $('ors-key').value.trim();
  const out = $('ors-result');
  if (!key || !state.from || !state.to) return;
  store('orsKey', key);
  out.textContent = t('computing');
  const coords = [state.from, ...state.via.map((v) => state.router.resolve(v)).filter(Boolean), state.to].map((p) => [p.lon, p.lat]);
  try {
    const res = await fetch('https://api.openrouteservice.org/v2/directions/wheelchair/geojson', {
      method: 'POST',
      headers: { Authorization: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ coordinates: coords }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
    const feat = json.features[0];
    L.geoJSON(feat, { style: { color: '#d97706', weight: 5, opacity: 0.9, dashArray: '10 6', className: 'route-line' } }).addTo(routeLayer);
    out.textContent = t('orsResult', { d: fmtDist(feat.properties.summary.distance) });
  } catch (err) {
    out.textContent = t('orsError', { e: err.message });
  }
}

// ---------------------------------------------------------------- Panneau, onglets, langue
function setPanelCollapsed(collapsed) {
  const panel = $('panel');
  panel.classList.toggle('collapsed', collapsed);
  $('panel-toggle').setAttribute('aria-expanded', String(!collapsed));
  $('panel-toggle').setAttribute('aria-label', t(collapsed ? 'showPanel' : 'hidePanel'));
  setTimeout(() => map.invalidateSize(), 50);
}

function setupTabs() {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const select = (tab) => {
    tabs.forEach((x) => {
      const on = x === tab;
      x.setAttribute('aria-selected', String(on));
      x.tabIndex = on ? 0 : -1;
      $(x.getAttribute('aria-controls')).hidden = !on;
    });
    setPanelCollapsed(false);
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      const next = tabs[(i + d + tabs.length) % tabs.length];
      next.focus();
      select(next);
    });
  });
}

function refreshLanguage() {
  applyStatic();
  document.title = t('title');
  document.querySelector('meta[name="description"]')?.setAttribute('content', t('metaDescription'));
  $('lang-btn').setAttribute('lang', getLang() === 'fr' ? 'en' : 'fr');
  renderTrips();
  renderEndpoints();
  if (state.pois) renderLayerList();
  if (state.network) $('data-date').textContent = t('dataDate', { d: new Date(state.network.generated).toLocaleDateString(dateLocale()) });
  if (state.lastResult) calculate();
  if (state.picking) $('pick-hint').textContent = t(state.picking === 'from' ? 'pickFromHint' : 'pickToHint');
}

function localDateTimeValue(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function bindUi() {
  setupTabs();
  $('lang-btn').addEventListener('click', () => { setLang(getLang() === 'fr' ? 'en' : 'fr'); refreshLanguage(); });
  $('panel-toggle').addEventListener('click', () => setPanelCollapsed(!$('panel').classList.contains('collapsed')));
  $('pick-from').addEventListener('click', () => startPicking('from'));
  $('pick-to').addEventListener('click', () => startPicking('to'));
  $('calc-btn').addEventListener('click', calculate);
  $('clear-btn').addEventListener('click', clearRoute);
  $('swap-btn').addEventListener('click', swapEndpoints);
  $('dir-to').addEventListener('click', () => setDirection(false));
  $('dir-from').addEventListener('click', () => setDirection(true));
  $('ors-btn').addEventListener('click', compareOrs);
  ['opt-steep', 'opt-hours', 'opt-date', 'opt-walk'].forEach((id) => $(id).addEventListener('change', () => { if (state.lastResult) calculate(); }));
  $('opt-date').value = localDateTimeValue(new Date());
  $('ors-key').value = recall('orsKey') || '';
  $('locate-btn').addEventListener('click', () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => setPoint('from', pos.coords.latitude, pos.coords.longitude, { fr: 'Ma position', en: 'My location' }),
      (err) => { $('status').textContent = err.message; setTimeout(() => { $('status').textContent = ''; }, 3000); },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.picking) startPicking(null); });
}

// ---------------------------------------------------------------- Démarrage
/** ?verif=photos : position de chaque photo reliée à l'ascenseur proposé (vert = ok, orange = à vérifier). */
async function showPhotoVerification() {
  const db = await loadJson('data/photos.json').catch(() => ({ photos: [] }));
  const layer = L.layerGroup().addTo(map);
  let pending = 0;
  for (const ph of db.photos) {
    if (ph.status !== 'ok') pending++;
    if (!ph.gps) continue;
    const color = ph.status === 'ok' ? '#146c2e' : '#d97706';
    const target = state.pois.features.find((f) => f.properties.osm === ph.osm);
    if (target) {
      const [x, y] = target.geometry.coordinates;
      L.polyline([ph.gps, [y, x]], { color, weight: 3, dashArray: '4 6', className: 'route-line' }).addTo(layer);
    }
    L.circleMarker(ph.gps, { radius: 9, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 })
      .bindPopup(() => `<h4>${esc(ph.source)}</h4>
        <dl><dt>${esc(t('status'))}</dt><dd>${esc(ph.status)}</dd>
        <dt>OSM</dt><dd>${esc(ph.name || '')} <a href="https://www.openstreetmap.org/${esc(ph.osm)}" target="_blank" rel="noopener">${esc(ph.osm || '—')}</a></dd>
        ${ph.distance != null ? `<dt>${esc(t('distance'))}</dt><dd>${ph.distance} m</dd>` : ''}
        ${ph.note ? `<dt>Note</dt><dd>${esc(ph.note)}</dd>` : ''}</dl>
        ${galleryHtml([{ src: ph.file, thumb: ph.thumb, caption: ph.caption, status: ph.status }], ph.name)}`)
      .addTo(layer);
  }
  $('status').textContent = t('photoVerifStatus', { n: db.photos.length, p: pending });
}

async function loadJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** Liens directs : ?trajet=<id> ou ?de=lat,lon&a=lat,lon (ex. depuis le QR code d'une fiche imprimée). */
function openFromUrl() {
  const q = new URLSearchParams(location.search);
  const trip = state.itineraries.itineraries.find((x) => x.id === q.get('trajet'));
  if (trip) { state.reversed = q.get('sens') === 'retour'; selectTrip(trip); return; }
  const parse = (v) => {
    const m = (v || '').match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/);
    return m ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
  };
  const from = parse(q.get('de'));
  if (!from) return;
  const to = parse(q.get('a')) || destinationPoint('ycm');
  const dest = Object.values(state.itineraries.destinations)
    .find((d) => Math.abs(d.lat - to.lat) < 1e-4 && Math.abs(d.lon - to.lon) < 1e-4);
  state.from = { ...from, label: null, street: q.get('rd') || undefined };
  state.to = dest ? { lat: dest.lat, lon: dest.lon, label: dest.name, snapWays: dest.snapWays } : { ...to, label: null, street: q.get('ra') || undefined };
  state.activeTrip = null;
  state.via = [];
  renderTrips();
  renderEndpoints();
  calculate();
}

async function init() {
  const qLang = new URLSearchParams(location.search).get('lang');
  setLang(qLang === 'en' || qLang === 'fr' ? qLang : getLang());
  bindUi();
  refreshLanguage();
  $('status').textContent = t('loading');
  try {
    const [network, pois, itineraries] = await Promise.all([
      loadJson('data/network.json'), loadJson('data/pois.geojson'), loadJson('data/itineraries.json'),
    ]);
    const corrections = await loadJson('data/corrections.json').catch(() => null);
    state.network = network;
    addCorrectionPois(pois, corrections);
    addElevatorNotes(pois, corrections);
    addStepsWays(pois, network, corrections);
    state.pois = pois;
    state.itineraries = itineraries;
    indexPhotos(await loadJson('data/photos.json').catch(() => ({ photos: [] })));
    state.router = new Router(network, corrections);
    state.to = destinationPoint('ycm');
    buildLayers();
    refreshLanguage();
    $('status').textContent = '';
    if (VERIFY_PHOTOS) showPhotoVerification();
    openFromUrl();
  } catch (err) {
    console.error(err);
    $('status').textContent = t('loadError');
  }
}

init();
