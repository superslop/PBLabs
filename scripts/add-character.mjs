#!/usr/bin/env node
// Import a custom character GLB into public/assets/chars.
//
// The model must use the Point Blank 63-bone skeleton names so existing
// animations, hitboxes, weapon attachment, and ragdoll data can be reused.
// Example:
//   node scripts/add-character.mjs --glb ./my_char.glb --name my_char \
//     --team blue --base swat_male --item-id 602099
// Use --override-base instead of --item-id to replace the base character's
// item mapping for local testing. Use --dry-run to validate only.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_BONES = [
  "Root", "Pelvis", "IK", "Spine1", "Spine2", "Spine3", "Neck", "Head",
  "R Clavicle", "R UpperArm", "R Forearm", "R Hand",
  "L Clavicle", "L UpperArm", "L Forearm", "L Hand",
  "L Thigh", "L Calf", "L Foot", "L Toe",
  "R Thigh", "R Calf", "R Foot", "R Toe",
];

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "dry-run" || key === "override-base") out[key] = true;
    else {
      if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
      out[key] = argv[++i];
    }
  }
  return out;
}

function readGlb(file) {
  const data = readFileSync(file);
  if (data.length < 20 || data.toString("ascii", 0, 4) !== "glTF") {
    throw new Error(`${file} is not a binary glTF (.glb) file`);
  }
  const version = data.readUInt32LE(4);
  if (version !== 2) throw new Error(`Unsupported GLB version ${version}; expected 2`);
  const jsonLength = data.readUInt32LE(12);
  const jsonType = data.toString("ascii", 16, 20);
  if (jsonType !== "JSON") throw new Error("GLB JSON chunk is missing");
  return JSON.parse(data.subarray(20, 20 + jsonLength).toString("utf8"));
}

function validateGlb(glb) {
  const nodes = glb.nodes ?? [];
  const skins = glb.skins ?? [];
  if (!skins.length) throw new Error("GLB has no skin/skeleton");
  const jointNames = new Set();
  for (const skin of skins) {
    for (const joint of skin.joints ?? []) {
      const name = nodes[joint]?.name;
      if (name) jointNames.add(name);
    }
  }
  const missing = REQUIRED_BONES.filter((bone) => !jointNames.has(bone));
  if (missing.length) {
    throw new Error(`GLB skeleton is missing required Point Blank bones: ${missing.join(", ")}`);
  }
  if (!(glb.meshes ?? []).length) throw new Error("GLB has no meshes");
  let triangles = 0;
  for (const mesh of glb.meshes) {
    for (const primitive of mesh.primitives ?? []) {
      const accessor = primitive.indices !== undefined
        ? glb.accessors?.[primitive.indices]
        : glb.accessors?.[primitive.attributes?.POSITION];
      if (accessor?.count) triangles += Math.floor(accessor.count / 3);
    }
  }
  return {
    bones: jointNames.size,
    triangles,
    textures: (glb.images ?? []).length,
    animations: (glb.animations ?? []).length,
  };
}

const opt = args(process.argv.slice(2));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetsRoot = path.resolve(opt["assets-root"] ?? path.join(root, "public/assets"));
const charsRoot = path.join(assetsRoot, "chars");
const glbPath = opt.glb ? path.resolve(opt.glb) : "";
const name = String(opt.name ?? "").trim().toLowerCase();
const team = String(opt.team ?? "").trim().toLowerCase();
const baseName = String(opt.base ?? (team === "red" ? "rebel_male" : "swat_male")).trim();
const itemId = opt["item-id"] ? Number(opt["item-id"]) : null;

if (!glbPath || !existsSync(glbPath)) throw new Error("Pass an existing --glb file");
if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error("--name must use lowercase letters, numbers, _ or -");
if (team !== "red" && team !== "blue") throw new Error("--team must be red or blue");
if (!opt["override-base"] && (!Number.isInteger(itemId) || itemId <= 0)) {
  throw new Error("Pass --item-id <character item ID> or --override-base");
}

const stats = validateGlb(readGlb(glbPath));
const indexPath = path.join(charsRoot, "index.json");
const index = JSON.parse(readFileSync(indexPath, "utf8"));
const base = index.chars.find((entry) => entry.name === baseName);
if (!base) throw new Error(`Base character not found in chars/index.json: ${baseName}`);
if (index.chars.some((entry) => entry.name === name)) throw new Error(`Character already exists: ${name}`);

const entry = structuredClone(base);
entry.name = name;
entry.id = name;
entry.team = team;
entry.source = `custom:${path.basename(glbPath)}`;
entry.pack = null;
entry.client = "custom";
entry.sourceVersion = "custom";
entry.itemName = name;
entry.model = `${name}/model.glb`;
entry.bones = stats.bones;
entry.tris = stats.triangles;
entry.textures = stats.textures;
entry.clips = [];
entry.clipsFrom = base.clipsFrom ?? base.name;
entry.missingTextures = [];
entry.keyedGeometriesSkipped = 0;
if (entry.arms1pv) entry.arms1pv = { ...entry.arms1pv, model: `${name}/arms_1pv.glb` };

if (opt["override-base"]) {
  entry.itemId = base.itemId;
  entry.itemIds = [...(base.itemIds ?? [base.itemId])];
  base.itemIds = [];
  base.itemId = null;
} else {
  const owner = index.chars.find((candidate) => candidate.itemId === itemId || candidate.itemIds?.includes(itemId));
  if (owner) throw new Error(`Item ID ${itemId} already maps to character ${owner.name}; use another ID or --override-base`);
  entry.itemId = itemId;
  entry.itemIds = [itemId];
}

console.log(JSON.stringify({ name, team, base: baseName, itemId: entry.itemId, ...stats }, null, 2));
if (opt["dry-run"]) {
  console.log("Dry run only; no files changed.");
  process.exit(0);
}

const targetDir = path.join(charsRoot, name);
mkdirSync(targetDir, { recursive: true });
copyFileSync(glbPath, path.join(targetDir, "model.glb"));
for (const file of ["arms_1pv.glb", "ragdoll.json"]) {
  const custom = path.join(path.dirname(glbPath), file);
  const source = existsSync(custom) ? custom : path.join(charsRoot, baseName, file);
  if (existsSync(source)) copyFileSync(source, path.join(targetDir, file));
}
const customTextures = path.join(path.dirname(glbPath), "tex");
if (existsSync(customTextures)) cpSync(customTextures, path.join(targetDir, "tex"), { recursive: true });
index.chars.push(entry);
writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
console.log(`Added ${name} to ${indexPath}`);
console.log(`Model: ${path.join(targetDir, "model.glb")}`);
