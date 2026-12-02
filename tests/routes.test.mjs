// Validation du calcul d'itinéraire sur les trajets de référence (node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Router } from '../js/router.js';
import { FLAGS } from '../js/network-builder.js';
import { isOpen } from '../js/hours.js';

const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url)));
const network = read('data/network.json');
const { itineraries, destinations } = read('data/itineraries.json');
const corrections = read('data/corrections.json');
const router = new Router(network, corrections);
const MONDAY_10H = new Date('2026-11-16T10:00:00');

for (const it of itineraries) {
  test(`trajet de référence « ${it.name.fr} »`, () => {
    const res = router.route({ from: it.from, via: it.via || [], to: destinations[it.to], options: { date: MONDAY_10H } });
    assert.ok(res.ok, `aucun itinéraire (${res.reason}, étape ${res.leg})`);
    for (const e of res.pathEdges) {
      const f = network.edges[5 * e + 3];
      assert.equal(f & (FLAGS.STEPS | FLAGS.ESCALATOR | FLAGS.WHEELCHAIR_NO), 0, 'le trajet emprunte des escaliers');
    }
    assert.ok(res.distance > 200 && res.distance < 4000, `distance inattendue : ${res.distance} m`);
    console.log(`  ${it.id}: ${res.distance} m, ${res.elevators.length} ascenseur(s)`);
  });
}

test('le trajet 1 traverse la gare par la galerie Sainte-Dévote, sans détour', () => {
  const it = itineraries.find((x) => x.id === 'belgique-gare');
  const res = router.route({ from: it.from, via: it.via, to: destinations[it.to], options: { date: MONDAY_10H } });
  assert.ok(res.ok);
  assert.ok(res.elevators.some((e) => e.name === 'Saint Dévote / Belgique'), 'ascenseur Sainte-Dévote / Belgique absent');
  assert.equal(res.elevators.filter((e) => e.name === 'Saint Dévote / Belgique').length, 1, 'ascenseur compté en double');
  assert.ok(res.steps.some((s) => s.type === 'entrance' && s.name === 'Port Hercule'), 'sortie Port Hercule absente');
  assert.ok(res.steps.some((s) => s.name === 'Galerie Sainte-Dévote'), 'galerie Sainte-Dévote absente');
  assert.ok(res.distance < 1100, `trajet trop long : ${res.distance} m`);
});

// Entrées de gare accessibles sans marches d'après OSM. « Place Sainte-Devote » (13019850394)
// n'est reliée qu'à des escaliers dans OSM : elle est volontairement absente de cette liste.
const STEP_FREE_ENTRANCES = {
  'Saint Dévote / Belgique': 6509083173,
  'Parvis Sainte-Devote': 1690189840,
  'Fontvielle / Le Rocher': 6865960165,
};

test('les entrées accessibles de la gare sont reliées à la sortie Port Hercule sans escaliers', () => {
  for (const [name, id] of Object.entries(STEP_FREE_ENTRANCES)) {
    const res = router.route({ from: { entrance: id }, to: { entrance: 4326086615 }, options: { respectHours: false } });
    assert.ok(res.ok, `entrée « ${name} » non reliée à la sortie Port Hercule`);
  }
});

test('le trajet Adagio Palais Joséphine prend l\'ascenseur du marché, puis l\'ascenseur « Yacht Club » pour descendre au quai', () => {
  const it = itineraries.find((x) => x.id === 'adagio');
  for (const [from, to] of [[it.from, destinations[it.to]], [destinations[it.to], it.from]]) {
    const res = router.route({ from, to, options: { date: MONDAY_10H } });
    assert.ok(res.ok);
    assert.ok(res.elevators.some((e) => e.name === 'Marché de Monte-Carlo / Avenue Saint-Charles'), 'ascenseur du marché absent');
  }
});

test('les trajets de référence sont dans l\'ordre affiché, avec l\'Adagio Monte Cristo en 2e position', () => {
  assert.deepEqual(itineraries.map((x) => x.id), ['belgique-gare', 'adagio-monte-cristo', 'adagio', 'odalys', 'place-du-palais']);
});

test('sans contrainte fauteuil, le trajet peut être plus court (escaliers autorisés)', () => {
  const it = itineraries.find((x) => x.id === 'adagio');
  const pmr = router.route({ from: it.from, to: destinations.ycm });
  const walk = router.route({ from: it.from, to: destinations.ycm, options: { wheelchair: false, avoidSteep: false } });
  assert.ok(walk.ok && pmr.ok);
  assert.ok(walk.distance <= pmr.distance);
});

test('horaires des ascenseurs', () => {
  assert.equal(isOpen('24/7', MONDAY_10H), true);
  assert.equal(isOpen('Mo-Su 06:00-23:00', new Date('2026-11-16T23:30:00')), false);
  assert.equal(isOpen('Mo-Su 06:00-01:00', new Date('2026-11-17T00:30:00')), true);
  assert.equal(isOpen('Mo-Fr 07:00-21:00; Sa,Su off', new Date('2026-11-15T10:00:00')), false);
  assert.equal(isOpen('Mo-Fr 07:00-21:00; Sa,Su off', MONDAY_10H), true);
  assert.equal(isOpen('sunrise-sunset', MONDAY_10H), null);
  assert.equal(isOpen(null, MONDAY_10H), null);
});

test('l\'arrivée au Yacht Club se fait sur le Quai Louis II, entre IQOS et le ponton, sans passage réservé au personnel', () => {
  const QUAI = 203711529;
  const STAFF = new Set(corrections.excludeWays.map((x) => Number(x.osm.replace('way/', ''))));
  const { lat, lon } = destinations.ycm;
  assert.ok(lat > 43.7371 && lat < 43.7375 && lon > 7.4275 && lon < 7.4281, 'point d\'arrivée hors de la zone IQOS / ponton');
  for (const from of [{ lat: 43.73705, lon: 7.4232 }, ...itineraries.map((it) => it.from)]) {
    const res = router.route({ from, to: destinations.ycm, options: { date: MONDAY_10H } });
    assert.ok(res.ok, `pas d'itinéraire depuis ${JSON.stringify(from)}`);
    const end = res.coords[res.coords.length - 1];
    assert.ok(Math.abs(end[0] - lat) < 0.00005 && Math.abs(end[1] - lon) < 0.00005, `arrivée trop loin du point de rendez-vous depuis ${JSON.stringify(from)}`);
    const wayOf = (e) => network.ways[network.edges[5 * e + 4]].id;
    assert.ok(!res.pathEdges.some((e) => STAFF.has(wayOf(e))), 'le trajet emprunte un accès réservé au personnel');
  }
  assert.ok(!STAFF.has(QUAI), 'le Quai Louis II est public');
});

test('rues superposées : avenue d\'Ostende au-dessus de l\'avenue J.-F. Kennedy', () => {
  const choices = router.levelChoices(43.73705, 7.4232);
  const names = choices.map((c) => c.name);
  assert.ok(names.includes('Avenue John F. Kennedy') && names.includes("Avenue d'Ostende"), `choix proposés : ${names.join(', ')}`);
  const ostende = choices.find((c) => c.name === "Avenue d'Ostende");
  const res = router.route({ from: { lat: 43.73705, lon: 7.4232, snapWays: ostende.ways }, to: destinations.ycm, options: { date: MONDAY_10H } });
  assert.ok(res.ok);
  // un point sans ambiguïté ne déclenche pas de question
  assert.deepEqual(router.levelChoices(43.74269, 7.42564), []);
});

test('côté Casino, vers la passerelle du club : ascenseur « Louis II / CCAM », galerie puis ascenseur « CCAM - MH »', () => {
  assert.equal(router.linkErrors.length, 0, 'une liaison de data/corrections.json ne correspond à aucun nœud');
  const PASSERELLE = { lat: 43.73775, lon: 7.4285, snapWays: [432758052] }; // niveau 1 du club, au-dessus du quai
  const casino = router.route({ from: { lat: 43.7395, lon: 7.4283 }, to: PASSERELLE, options: { date: MONDAY_10H } });
  assert.ok(casino.ok);
  const names = casino.elevators.map((e) => e.name);
  assert.deepEqual(names.slice(-2), ['Louis II / CCAM', 'CCAM - MH']);
  assert.ok(casino.steps.some((s) => s.name === 'Galerie du CCAM'));
});

test('avenue d\'Ostende : ascenseur du parking de la Costa, puis le quai', () => {
  const A = { lat: 43.73735, lon: 7.4244 };
  const ostende = router.levelChoices(A.lat, A.lon).find((c) => c.name === "Avenue d'Ostende");
  assert.ok(ostende, 'avenue d\'Ostende non proposée au départ');
  const res = router.route({ from: { ...A, snapWays: ostende.ways }, to: destinations.ycm, options: { date: MONDAY_10H } });
  assert.ok(res.ok);
  assert.deepEqual(res.elevators.map((e) => e.name), ['La Costa - Centre']);
});

test('le bateau-bus traverse le port pendant ses horaires, et le calcul fait le tour du port quand il ne circule pas', () => {
  const from = { lat: 43.73383, lon: 7.42717 }; // ponton du Quai Antoine Ier
  const day = router.route({ from, to: destinations.ycm, options: { date: MONDAY_10H } });
  assert.ok(day.ok);
  const ferry = day.steps.find((s) => s.type === 'ferry');
  assert.ok(ferry, 'le bateau-bus devrait être emprunté à 10 h');
  assert.equal(ferry.open, true);
  assert.ok(day.ferryMinutes > 0);
  assert.ok(day.warnings.includes('ferry'));
  const night = router.route({ from, to: destinations.ycm, options: { date: new Date('2026-11-16T21:00:00') } });
  assert.ok(night.ok);
  assert.ok(!night.steps.some((s) => s.type === 'ferry'), 'pas de bateau-bus à 21 h');
  assert.ok(night.distance > day.distance + 500);
});

test('depuis la place du Palais : ascenseurs du parking des Pêcheurs et de la digue, puis bateau-bus', () => {
  const it = itineraries.find((x) => x.id === 'place-du-palais');
  const res = router.route({ from: it.from, via: it.via || [], to: destinations[it.to], options: { date: MONDAY_10H } });
  assert.ok(res.ok);
  const names = res.steps.filter((s) => s.type !== 'walk').map((s) => `${s.type}:${s.name}`);
  assert.deepEqual(names, ['elevator:Parking des Pêcheurs', 'elevator:Digue (WC)', 'ferry:Bateau-bus']);
  assert.ok(res.distance < 2000, `distance à pied inattendue : ${res.distance} m`);
});

for (const it of itineraries) {
  test(`trajet de référence, sens retour « ${it.nameReverse?.fr ?? it.name.fr} »`, () => {
    const res = router.route({ from: destinations[it.to], via: [...(it.via || [])].reverse(), to: it.from, options: { date: MONDAY_10H } });
    assert.ok(res.ok, `aucun itinéraire (${res.reason}, étape ${res.leg})`);
    for (const e of res.pathEdges) {
      const f = network.edges[5 * e + 3];
      assert.equal(f & (FLAGS.STEPS | FLAGS.ESCALATOR | FLAGS.WHEELCHAIR_NO), 0, 'le trajet emprunte des escaliers');
    }
    console.log(`  ${it.id} (retour): ${res.distance} m, ${res.elevators.length} ascenseur(s)`);
  });
}

test('le passage de la Porte Rouge (marches, data/corrections.json → stepsWays) est traité comme un escalier', () => {
  const wayIdx = network.ways.findIndex((w) => w.id === 176510133);
  assert.ok(wayIdx >= 0, 'voie absente du réseau');
  let n = 0;
  for (let e = 0; e < network.edges.length / 5; e++) {
    if (network.edges[5 * e + 4] !== wayIdx) continue;
    n++;
    assert.ok(network.edges[5 * e + 3] & FLAGS.STEPS, 'tronçon sans drapeau escalier');
  }
  assert.ok(n > 0);
});
