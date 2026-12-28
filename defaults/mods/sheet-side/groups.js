import { setShared, shared } from "herdr";

export const DEFAULT_GROUPS = [
  { id: "business", name: "Business" },
  { id: "tooling", name: "Tooling" },
  { id: "personal", name: "Personal" },
];

export function getGroups() {
  const saved = shared("project.groups");
  if (Array.isArray(saved) && saved.length) return saved;
  return DEFAULT_GROUPS;
}

export function setGroups(groups) {
  setShared("project.groups", groups);
}

export function getGroupMap() {
  const map = shared("project.group_map");
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function setProjectGroup(projectId, groupId) {
  const map = { ...getGroupMap() };
  if (groupId) map[projectId] = groupId;
  else delete map[projectId];
  setShared("project.group_map", map);
}

export function addGroup(rawName) {
  const name = String(rawName ?? "").trim();
  if (!name) return null;
  const groups = [...getGroups()];
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "space";
  let id = base;
  let n = 2;
  while (groups.some(g => g.id === id)) id = `${base}-${n++}`;
  const created = { id, name };
  groups.push(created);
  setGroups(groups);
  return created;
}

export function deleteGroup(groupId) {
  const groups = getGroups().filter(g => g.id !== groupId);
  setGroups(groups);
  const map = { ...getGroupMap() };
  let changed = false;
  for (const [pid, gid] of Object.entries(map)) {
    if (gid === groupId) {
      delete map[pid];
      changed = true;
    }
  }
  if (changed) setShared("project.group_map", map);
}
