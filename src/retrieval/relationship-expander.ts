import type { Relationship } from '../domain/model';

export interface RelationshipExpansion {
  requestedHops: 0 | 1 | 2;
  includedStakeholderIds: string[];
  hopByStakeholderId: Record<string, number>;
}

export function expandStakeholders(
  startingStakeholderIds: string[],
  relationships: Relationship[],
  requestedHops: number,
): RelationshipExpansion {
  if (!Number.isInteger(requestedHops) || requestedHops < 0 || requestedHops > 2) {
    throw new Error('Relationship expansion hanya mendukung 0 sampai 2 hop.');
  }
  const hopById = new Map<string, number>();
  let frontier = new Set(startingStakeholderIds);
  for (const stakeholderId of frontier) {
    hopById.set(stakeholderId, 0);
  }
  for (let hop = 1; hop <= requestedHops && frontier.size > 0; hop += 1) {
    const next = new Set<string>();
    for (const relationship of relationships) {
      if (frontier.has(relationship.sourceStakeholderId)) {
        next.add(relationship.targetStakeholderId);
      }
      if (frontier.has(relationship.targetStakeholderId)) {
        next.add(relationship.sourceStakeholderId);
      }
    }
    frontier = new Set([...next].filter((stakeholderId) => !hopById.has(stakeholderId)));
    for (const stakeholderId of frontier) {
      hopById.set(stakeholderId, hop);
    }
  }
  return {
    requestedHops: requestedHops as 0 | 1 | 2,
    includedStakeholderIds: [...hopById.keys()].sort(),
    hopByStakeholderId: Object.fromEntries(
      [...hopById.entries()].sort(([left], [right]) => left.localeCompare(right)),
    ),
  };
}
