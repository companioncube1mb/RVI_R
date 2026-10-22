import * as THREE from 'three';

// ローポリ人間を生成する。関節ごとに Group(ピボット)を持つので回転させるだけでアニメーションできる。
export function createLowPolyHuman({
  skin = 0xf1c27d,
  shirt = 0x3b82f6,
  pants = 0x374151,
  shoes = 0x1f2937,
  hair = 0x3f2a1d,
  segments = 6, // 円柱の分割数。小さいほどカクカク
} = {}) {
  const mat = (color) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.9 });
  const m = { skin: mat(skin), shirt: mat(shirt), pants: mat(pants), shoes: mat(shoes), hair: mat(hair) };

  // ピボットから下に伸びるパーツ
  const limb = (length, rTop, rBottom, material) => {
    const g = new THREE.CylinderGeometry(rTop, rBottom, length, segments);
    g.translate(0, -length / 2, 0);
    const mesh = new THREE.Mesh(g, material);
    mesh.castShadow = true;
    return mesh;
  };
  const joint = (name, x, y, z, parent) => {
    const j = new THREE.Group();
    j.name = name;
    j.position.set(x, y, z);
    parent.add(j);
    return j;
  };

  const root = new THREE.Group();
  root.name = 'LowPolyHuman';
  const joints = {};

  // 腰(全体の基準)
  const hips = joints.hips = joint('hips', 0, 0.95, 0, root);
  const pelvis = limb(0.18, 0.15, 0.13, m.pants);
  pelvis.position.y = 0.09;
  hips.add(pelvis);

  // 胴体
  const spine = joints.spine = joint('spine', 0, 0.09, 0, hips);
  const chest = limb(0.48, 0.2, 0.15, m.shirt);
  chest.position.y = 0.48;
  spine.add(chest);

  // 首・頭
  const neck = joints.neck = joint('neck', 0, 0.48, 0, spine);
  const neckMesh = limb(0.08, 0.05, 0.06, m.skin);
  neckMesh.position.y = 0.08;
  neck.add(neckMesh);
  const head = joints.head = joint('head', 0, 0.08, 0, neck);
  const headMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.12, 0), m.skin);
  headMesh.scale.set(1, 1.15, 1);
  headMesh.position.y = 0.13;
  headMesh.castShadow = true;
  head.add(headMesh);
  const hairMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.125, 0), m.hair);
  hairMesh.scale.set(1.02, 0.7, 1.05);
  hairMesh.position.set(0, 0.19, -0.015);
  head.add(hairMesh);
  // 目
  const eyeGeo = new THREE.BoxGeometry(0.025, 0.03, 0.01);
  const eyeMat = mat(0x111111);
  for (const s of [-1, 1]) {
    const eye = new THREE.Mesh(eyeGeo, eyeMat);
    eye.position.set(0.045 * s, 0.14, 0.115);
    head.add(eye);
  }

  // 腕・脚(左右)
  for (const [side, s] of [['L', 1], ['R', -1]]) {
    const shoulder = joints[`upperArm${side}`] = joint(`upperArm${side}`, 0.24 * s, 0.44, 0, spine);
    shoulder.add(limb(0.3, 0.06, 0.05, m.shirt));
    const elbow = joints[`lowerArm${side}`] = joint(`lowerArm${side}`, 0, -0.3, 0, shoulder);
    elbow.add(limb(0.27, 0.045, 0.04, m.skin));
    const hand = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.09, 0.05), m.skin);
    hand.position.y = -0.31;
    elbow.add(hand);

    const hip = joints[`upperLeg${side}`] = joint(`upperLeg${side}`, 0.08 * s, 0, 0, hips);
    hip.add(limb(0.45, 0.085, 0.065, m.pants));
    const knee = joints[`lowerLeg${side}`] = joint(`lowerLeg${side}`, 0, -0.45, 0, hip);
    knee.add(limb(0.42, 0.06, 0.045, m.pants));
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.08, 0.22), m.shoes);
    foot.position.set(0, -0.46, 0.04);
    foot.castShadow = true;
    knee.add(foot);
  }

  root.userData.joints = joints;
  return root;
}

// 歩き/走りモーション。t は秒、speed は 0(待機)〜1(走り)
export function animateHuman(human, t, speed = 0.5) {
  const j = human.userData.joints;
  const f = 4 + speed * 6;
  const a = 0.15 + speed * 0.7;
  const p = Math.sin(t * f);
  j.upperLegL.rotation.x = p * a;
  j.upperLegR.rotation.x = -p * a;
  j.lowerLegL.rotation.x = Math.max(0, -Math.cos(t * f)) * a * 1.4;
  j.lowerLegR.rotation.x = Math.max(0, Math.cos(t * f)) * a * 1.4;
  j.upperArmL.rotation.x = -p * a * 0.9;
  j.upperArmR.rotation.x = p * a * 0.9;
  j.lowerArmL.rotation.x = -0.2 - speed * 0.9;
  j.lowerArmR.rotation.x = -0.2 - speed * 0.9;
  j.upperArmL.rotation.z = 0.08;
  j.upperArmR.rotation.z = -0.08;
  j.hips.position.y = 0.95 + Math.abs(Math.cos(t * f)) * 0.03 * (0.3 + speed);
  j.spine.rotation.y = p * 0.1 * a;
  j.spine.rotation.x = speed * 0.15;
}
