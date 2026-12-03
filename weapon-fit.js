import {Box3, Matrix4, Vector3} from './vendor/three.module.js';

export function prepareWeapon(model, entry) {
  const toGrip = new Matrix4();
  if (entry.viewTransform) {
    // First-person exports use a different coordinate system from held models.
    toGrip.fromArray(entry.viewTransform);
  } else {
    const hand = model.userData.bones.get(entry.sourceHand || 'Bip01 R Hand');
    if (!hand) throw Error('Не удалось определить рукоять');
    toGrip.copy(hand);
    // Use the handle as the origin while keeping the source hand's orientation.
    if (entry.grip) toGrip.setPosition(...entry.grip);
    toGrip.invert();
  }
  for (const mesh of model.children) mesh.geometry.applyMatrix4(toGrip);
  model.matrixAutoUpdate = false;
  model.userData.gripInPalm = Boolean(entry.grip || entry.gripInPalm);
  return model;
}

const palmByPlayer = new WeakMap();
const bounds = new Box3();
const vertex = new Vector3();
const palmPosition = new Vector3();
const handName = 'Bip01 R Hand';
const forearmName = 'Bip01 R Forearm';

function findPalm(player) {
  const {definitions, meshes, bones} = player.userData;
  const hand = definitions.findIndex(bone => bone.name === handName);
  bounds.makeEmpty();
  for (const {boneIds, local} of meshes) {
    for (let i = 0; i < boneIds.length; i++) {
      if (boneIds[i] === hand) bounds.expandByPoint(vertex.fromArray(local, i * 3));
    }
  }
  if (bounds.isEmpty()) {
    // Some skins weight the glove entirely to finger bones.
    const toHand = bones.get(handName).clone().invert();
    for (const {boneIds, geometry} of meshes) {
      for (let i = 0; i < boneIds.length; i++) {
        if (definitions[boneIds[i]]?.name.startsWith('Bip01 R Finger')) {
          bounds.expandByPoint(vertex.fromBufferAttribute(geometry.attributes.position, i).applyMatrix4(toHand));
        }
      }
    }
  }
  if (!bounds.isEmpty()) return {bone: handName, center: bounds.getCenter(new Vector3())};

  // A few player exports weight the entire hand to the forearm. Sample its
  // distal vertices beyond the wrist and keep the result in that bone's space.
  const forearm = definitions.findIndex(bone => bone.name === forearmName);
  if (forearm >= 0 && bones.has(forearmName)) {
    const wrist = new Vector3().setFromMatrixPosition(bones.get(handName))
      .applyMatrix4(bones.get(forearmName).clone().invert());
    const axis = wrist.clone().normalize();
    const projection = (local, offset) => vertex.fromArray(local, offset).sub(wrist).dot(axis);
    let extent = 0;
    for (const {boneIds, local} of meshes) {
      for (let i = 0; i < boneIds.length; i++) {
        if (boneIds[i] === forearm) extent = Math.max(extent, projection(local, i * 3));
      }
    }
    if (extent > .1) {
      for (const {boneIds, local} of meshes) {
        for (let i = 0; i < boneIds.length; i++) {
          if (boneIds[i] !== forearm) continue;
          const distance = projection(local, i * 3);
          if (distance >= extent * .15 && distance <= extent * .7) bounds.expandByPoint(vertex.add(wrist));
        }
      }
      if (!bounds.isEmpty()) return {bone: forearmName, center: bounds.getCenter(new Vector3())};
    }
  }
  return {bone: handName, center: new Vector3()};
}

function palmFor(player) {
  if (!palmByPlayer.has(player)) palmByPlayer.set(player, findPalm(player));
  const {bone, center} = palmByPlayer.get(player);
  return palmPosition.copy(center).applyMatrix4(player.userData.bones.get(bone));
}

const handScale = new Matrix4();
const handPosition = new Vector3();
const elbowPosition = new Vector3();
export function fitWeapon(weapon, player, height) {
  const bones = player.userData.bones;
  const hand = bones.get(handName);
  const elbow = bones.get(forearmName);
  if (!hand) return;
  const heightScale = height / 60;
  let scale = heightScale;
  if (elbow) {
    handPosition.setFromMatrixPosition(hand);
    elbowPosition.setFromMatrixPosition(elbow);
    scale = Math.min(scale, handPosition.distanceTo(elbowPosition) / 11);
  }
  scale = Math.max(.22, Math.min(1.1, scale));
  handScale.makeScale(scale, scale, scale);
  weapon.matrix.multiplyMatrices(hand, handScale);
  if (weapon.userData.gripInPalm) weapon.matrix.setPosition(palmFor(player));
  weapon.matrixWorldNeedsUpdate = true;
}
