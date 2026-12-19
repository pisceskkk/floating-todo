import { DAY_KEYS } from './shared.js';

// Keep completed todos at the bottom, preserving manual order in both groups.
export function reorderItems(items, orderedIds) {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (orderedIds.length !== items.length || new Set(orderedIds).size !== items.length ||
      orderedIds.some((id) => !byId.has(id))) return items;
  const ordered = orderedIds.map((id) => byId.get(id));
  return [...ordered.filter((item) => !item.completed), ...ordered.filter((item) => item.completed)];
}

// Reorder only visible slots, retaining filtered-out tasks and their metadata.
export function reorderVisibleItems(items, orderedIds, groupByCompletion = true) {
  const ids = new Set(orderedIds);
  const byId = new Map(items.map(item => [item.id, item]));
  if (ids.size !== orderedIds.length || orderedIds.some(id => !byId.has(id))) return items;
  if (!orderedIds.length) return items;
  let index = 0;
  const merged = items.map(item => ids.has(item.id) ? orderedIds[index++] : item.id);
  if (!groupByCompletion) return merged.map((id) => byId.get(id));
  return reorderItems(items, merged);
}
export function recentTasks(itemsByDay) {
  return DAY_KEYS.flatMap(day =>
    (itemsByDay[day] || []).filter(item => !item.completed).map(item => ({ ...item, day }))
  ).slice(0, 3);
}
