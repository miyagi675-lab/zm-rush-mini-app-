import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import test from 'node:test';
import {parseMDL, disposeMDL} from '../mdl.js';
import {modelAssets} from '../model-assets.js';
import {weapons} from '../weapon-catalog.js';
import {prepareWeapon, fitWeapon} from '../weapon-fit.js';
import {applyMotionPose, resolveMotion} from '../motion.js';
import {Box3, Triangle, Vector3} from '../vendor/three.module.js';

const rebuilt = ['3567-v-mp5-11', '3669-fire-mp5', 'suppressed-mp5'];
const retargeted = [...rebuilt, 'mp5-agent', 'mp5-phosphor'];
async function load(file) {
  const bytes = gunzipSync(await readFile(new URL('../assets/' + (modelAssets[file] || file + '.gz'), import.meta.url)));
  return parseMDL(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}
const center = (model, name) => new Box3().setFromObject(model.children.find(mesh => mesh.material.userData.name === name)).getCenter(new Vector3());
function nearestSurface(model, target) {
  const triangle = new Triangle(), candidate = new Vector3(), nearest = new Vector3();
  let distance = Infinity;
  for (const mesh of model.children) {
    const positions = mesh.geometry.attributes.position;
    for (let i = 0; i < positions.count; i += 3) {
      triangle.a.fromBufferAttribute(positions, i);
      triangle.b.fromBufferAttribute(positions, i + 1);
      triangle.c.fromBufferAttribute(positions, i + 2);
      if (triangle.getArea() < 1e-9) continue;
      triangle.closestPointToPoint(target, candidate);
      if (candidate.distanceToSquared(target) < distance) {
        distance = candidate.distanceToSquared(target);
        nearest.copy(candidate);
      }
    }
  }
  return nearest;
}

test('MP5 previews keep the pistol grip and handguard while excluding viewmodel arms', async () => {
  for (const id of rebuilt) {
    const model = await load('weapons-v1/' + id + '.mdl');
    try {
      const names = model.children.map(mesh => mesh.material.userData.name);
      for (const name of ['handle.bmp', 'forearm.bmp', 'barrel.bmp', 'clip.bmp', 'buttstock.bmp']) {
        assert(names.includes(name), id + ': missing ' + name);
      }
      assert(!names.some(name => /^view_(glove|skin|finger)/i.test(name)), id + ': viewmodel arms were retained');
    } finally { disposeMDL(model); }
  }
});

test('retargeted MP5 grips stay at the right hand across player motions', async () => {
  const player = await load('gign.mdl');
  try {
    const handIndex = player.userData.definitions.findIndex(bone => bone.name === 'Bip01 R Hand');
    const palmBounds = new Box3();
    for (const {boneIds, local} of player.userData.meshes) {
      for (let i = 0; i < boneIds.length; i++) {
        if (boneIds[i] === handIndex) palmBounds.expandByPoint(new Vector3().fromArray(local, i * 3));
      }
    }
    const palm = palmBounds.getCenter(new Vector3());
    for (const id of retargeted) {
      const entry = weapons.find(weapon => weapon.id === id);
      const model = await load('weapons-v1/' + id + '.mdl');
      try {
        prepareWeapon(model, entry);
        const grip = entry.sourceHand === 'Bone_Righthand'
          ? center(model, 'handle.bmp') : nearestSurface(model, palm);
        assert(grip.length() < 4, id + ': pistol grip is separated from the wrist');
        if (entry.sourceHand === 'Bone_Righthand') {
          const front = center(model, 'forearm.bmp');
          const stock = center(model, 'buttstock.bmp');
          assert(front.x > stock.x + 5, id + ': barrel points backward');
          assert(center(model, 'clip.bmp').z < center(model, 'barrel.bmp').z, id + ': magazine points upward');
        }
        for (const motion of ['aim', 'shoot', 'reload', 'walk', 'crouch_idle']) {
          const resolved = resolveMotion(player.userData.sequences, motion, entry);
          assert(resolved.supported, motion);
          for (const time of [0, resolved.duration / 2, resolved.duration]) {
            applyMotionPose(player, resolved, time);
            fitWeapon(model, player, 60);
            const wrist = new Vector3().setFromMatrixPosition(player.userData.bones.get('Bip01 R Hand'));
            const heldGrip = grip.clone().applyMatrix4(model.matrix);
            assert(heldGrip.distanceTo(wrist) < 4.5, id + ': grip detached during ' + motion);
          }
        }
      } finally { disposeMDL(model); }
    }
  } finally { disposeMDL(player); }
});

test('first-person straight knives point away from the wrist instead of across the palm', async () => {
  const referenceEntry = weapons.find(weapon => weapon.id === 'bayonet-white');
  const reference = prepareWeapon(await load('weapons-v1/bayonet-white.mdl'), referenceEntry);
  const direction = center(reference, 'KLINOK1.bmp').sub(center(reference, 'FRONTDRJAK.bmp')).normalize();
  disposeMDL(reference);
  const player = await load('gign.mdl');
  try {
    for (const id of ['default-knife-marble-fade', 'tron-knife-1', 'tron-knife-2', 'tron-knife-3', 'bayonet-blue-galaxy']) {
      const entry = weapons.find(weapon => weapon.id === id);
      const model = prepareWeapon(await load('weapons-v1/' + id + '.mdl'), entry);
      try {
        let tip = new Vector3();
        for (const mesh of model.children) {
          const positions = mesh.geometry.attributes.position;
          for (let i = 0; i < positions.count; i++) {
            const point = new Vector3().fromBufferAttribute(positions, i);
            if (point.lengthSq() > tip.lengthSq()) tip.copy(point);
          }
        }
        assert(tip.clone().normalize().dot(direction) > .85, id + ': blade points across the hand');
        assert(nearestSurface(model, new Vector3()).length() < .5, id + ': handle misses the palm');
        for (const motion of ['aim', 'shoot', 'walk', 'crouch_idle']) {
          const resolved = resolveMotion(player.userData.sequences, motion, entry);
          assert(resolved.supported, motion);
          for (const time of [0, resolved.duration / 2, resolved.duration]) {
            applyMotionPose(player, resolved, time);
            fitWeapon(model, player, 60);
            const wrist = new Vector3().setFromMatrixPosition(player.userData.bones.get('Bip01 R Hand'));
            const handle = new Vector3().applyMatrix4(model.matrix);
            assert(handle.distanceTo(wrist) < 4, id + ': handle detached during ' + motion);
          }
        }
      } finally { disposeMDL(model); }
    }
  } finally { disposeMDL(player); }
});

test('all catalog mounts are finite; M4A4 previews point forward', async () => {
  const player = await load('gign.mdl');
  try {
    for (const entry of weapons) {
      const model = await load('weapons-v1/' + entry.id + '.mdl');
      try {
        prepareWeapon(model, entry);
        const box = new Box3().setFromObject(model);
        const size = box.getSize(new Vector3());
        assert(size.toArray().every(Number.isFinite) && size.length() >= 3 && size.length() < 60, entry.id + ': invalid equipped bounds');
        if (entry.id.startsWith('m4a4-')) {
          assert(box.max.x > -box.min.x + 7, entry.id + ': rifle points back at the player');
          assert(size.x > 2 * size.z, entry.id + ': rifle points vertically');
        }
        for (const name of ['aim', 'shoot', 'walk', 'crouch_idle']) {
          const motion = resolveMotion(player.userData.sequences, name, entry);
          applyMotionPose(player, motion, motion.duration / 2);
          fitWeapon(model, player, 60);
          const wrist = new Vector3().setFromMatrixPosition(player.userData.bones.get('Bip01 R Hand'));
          const mounted = new Vector3().setFromMatrixPosition(model.matrix);
          assert(model.matrix.elements.every(Number.isFinite) && mounted.distanceTo(wrist) < 4.5, entry.id + ': detached in ' + name);
        }
      } finally { disposeMDL(model); }
    }
  } finally { disposeMDL(player); }
});

test('Howl 60106 mounts via the receiver grip, with the muzzle ahead of the stock', async () => {
  const entry = weapons.find(item => item.id === 'm4a4-howl-60106');
  const model = await load('weapons-v1/' + entry.id + '.mdl');
  try {
    prepareWeapon(model, entry);
    assert(model.userData.gripInPalm, 'Viewmodel mount must use the palm');
    assert(nearestSurface(model, new Vector3()).length() < 1, 'Grip must meet the weapon');
    const stock = center(model, 'buttstock.bmp');
    const muzzle = center(model, 'silencer.bmp');
    assert(stock.x < -4 && muzzle.x > 25, 'Weapon must be held muzzle-first');
  } finally { disposeMDL(model); }
});

test('same-shape karambits use the handle rather than the ring and follow the reverse-grip reference', async () => {
  const variants = {
    'karambit-autotronic': ['KLINOK_1.bmp', 'KOLCO_1.bmp'],
    'karambit-ruby': ['PART_11.bmp', 'PART_17.bmp'],
    'karambit-ocassion': ['PART_11.bmp', 'PART_17.bmp'],
    'karambit-blue-dreamer': ['PART_11.bmp', 'PART_21.bmp'],
  };
  for (const [id, [bladeName, ringName]] of Object.entries(variants)) {
    const entry = weapons.find(item => item.id === id);
    const model = await load('weapons-v1/' + id + '.mdl');
    try {
      prepareWeapon(model, entry);
      assert(model.userData.gripInPalm, id + ': mount must use the palm');
      assert(nearestSurface(model, new Vector3()).length() < .6, id + ': missed the handle');
      const blade = center(model, bladeName), ring = center(model, ringName);
      assert(blade.z < -5 && ring.z > 1 && ring.length() > 2.5, id + ': blade and ring do not match reverse grip');
    } finally { disposeMDL(model); }
  }
});

test('forearm-weighted hands stay centered beyond the wrist across poses', async () => {
  const entry = weapons.find(item => item.id === 'karambit-autotronic');
  const model = prepareWeapon(await load('weapons-v1/' + entry.id + '.mdl'), entry);
  try {
    for (const id of ['p2_fluorite', 'p2_ronaldmc_v2', 'p2_slayer02']) {
      const player = await load('players-v1/' + id + '.mdl');
      try {
        let localCenter;
        for (const name of ['aim', 'shoot', 'walk', 'crouch_idle']) {
          const motion = resolveMotion(player.userData.sequences, name, entry);
          for (const time of [0, motion.duration / 2]) {
            applyMotionPose(player, motion, time);
            fitWeapon(model, player, 60);
            const bones = player.userData.bones;
            const elbow = new Vector3().setFromMatrixPosition(bones.get('Bip01 R Forearm'));
            const wrist = new Vector3().setFromMatrixPosition(bones.get('Bip01 R Hand'));
            const grip = new Vector3().setFromMatrixPosition(model.matrix);
            assert(grip.clone().sub(wrist).dot(wrist.clone().sub(elbow).normalize()) > .3, id + ': grip still at the wrist');
            grip.applyMatrix4(bones.get('Bip01 R Forearm').clone().invert());
            localCenter ??= grip.clone();
            assert(grip.distanceTo(localCenter) < 1e-5, id + ': palm drifts during ' + name);
          }
        }
      } finally { disposeMDL(player); }
    }
  } finally { disposeMDL(model); }
});
