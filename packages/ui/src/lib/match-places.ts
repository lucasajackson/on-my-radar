/**
 * The radars and arrays whose name holds what was typed, the earliest match first. A radar also
 * answers to its tagline and its array's name, after the ones whose own name matches.
 */
import type { RadarDto, TopicDto } from '@onmyradar/contract';

export function matchPlaces(
  query: string,
  radars: readonly RadarDto[],
  topics: readonly TopicDto[],
): { radars: RadarDto[]; topics: TopicDto[] } {
  const wanted = query.trim().toLocaleLowerCase();
  if (!wanted) return { radars: [], topics: [] };
  const at = (words: string) => words.toLocaleLowerCase().indexOf(wanted);
  const named = <T extends { name: string }>(all: readonly T[]) =>
    all.filter((x) => at(x.name) >= 0).sort((a, b) => at(a.name) - at(b.name));
  const byName = named(radars);
  const byRest = radars.filter(
    (r) => !byName.includes(r) && at(`${r.tagline ?? ''}\n${r.topic?.name ?? ''}`) >= 0,
  );
  return { radars: [...byName, ...byRest], topics: named(topics.filter((t) => !t.archived)) };
}
