export type Edge = "left" | "right" | "up" | "down";
export type Group = { ids: string[]; selected: string | null };
export type Branch = {
  direction: "right" | "down";
  share: number;
  first: Layout;
  second: Layout;
};
export type Layout = Group | Branch;

export function groups(layout: Layout): Group[] {
  if ("ids" in layout) {
    return [layout];
  }
  return [...groups(layout.first), ...groups(layout.second)];
}

function join(branch: Branch, first: Layout | null, second: Layout | null): Layout | null {
  if (!first || !second) {
    return first ?? second;
  }
  return { ...branch, first, second };
}

// Also used when saving: temporary tabs are absent from the allowed IDs.
export function restoreLayout(value: unknown, ids: string[], active: string | null): Layout {
  const remaining = new Set(ids);
  function read(node: unknown): Layout | null {
    if (!node || typeof node !== "object") {
      return null;
    }
    if ("ids" in node && Array.isArray(node.ids)) {
      const members = node.ids.filter((id): id is string => typeof id === "string" && remaining.delete(id));
      if (!members.length) {
        return null;
      }
      const selected = "selected" in node && typeof node.selected === "string" ? node.selected : null;
      return { ids: members, selected: selected && members.includes(selected) ? selected : members[0] };
    }
    if (!("direction" in node && "first" in node && "second" in node)) {
      return null;
    }
    const first = read(node.first);
    const second = read(node.second);
    if (!first || !second) {
      return first ?? second;
    }
    const direction = node.direction === "down" ? "down" : "right";
    const share = "share" in node && typeof node.share === "number" && node.share >= 10 && node.share <= 90
      ? node.share : 50;
    return { direction, share, first, second };
  }

  const root = read(value) ?? { ids: [], selected: null };
  const leaves = groups(root);
  const group = leaves.find((leaf) => active && leaf.ids.includes(active)) ?? leaves[0];
  group.ids.push(...remaining);
  if (active && group.ids.includes(active)) {
    group.selected = active;
  }
  group.selected ??= group.ids[0] ?? null;
  return root;
}

function replace(root: Layout, target: Group, replacement: Layout | null): Layout | null {
  if ("ids" in root) {
    return root === target ? replacement : root;
  }
  return join(root, replace(root.first, target, replacement), replace(root.second, target, replacement));
}

export function removeTab(root: Layout, id: string): Layout {
  const source = groups(root).find((group) => group.ids.includes(id));
  if (!source) {
    return root;
  }
  const index = source.ids.indexOf(id);
  source.ids.splice(index, 1);
  if (source.selected === id) {
    source.selected = source.ids[index] ?? source.ids.at(-1) ?? null;
  }
  if (!source.ids.length) {
    return replace(root, source, null) ?? source;
  }
  return root;
}

export function moveTab(root: Layout, id: string, target: Group, index: number, edge?: Edge): Layout {
  const leaves = groups(root);
  const source = leaves.find((group) => group.ids.includes(id));
  if (!source || !leaves.includes(target)) {
    return root;
  }
  if (source === target) {
    if (source.ids.length === 1) {
      return root;
    }
    if (source.ids.indexOf(id) < index) {
      index--;
    }
  }
  root = removeTab(root, id);
  if (!edge) {
    target.ids.splice(index, 0, id);
    target.selected = id;
    return root;
  }
  const added = { ids: [id], selected: id };
  const before = edge === "left" || edge === "up";
  return replace(root, target, {
    direction: edge === "left" || edge === "right" ? "right" : "down",
    share: 50,
    first: before ? added : target,
    second: before ? target : added,
  }) ?? root;
}

export function removeGroup(root: Layout, source: Group): Layout {
  if ("ids" in root) {
    return root;
  }
  if (root.first === source || root.second === source) {
    return root.first === source ? root.second : root.first;
  }
  return { ...root, first: removeGroup(root.first, source), second: removeGroup(root.second, source) };
}
