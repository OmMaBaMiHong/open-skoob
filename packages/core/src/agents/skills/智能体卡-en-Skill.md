---
name: Agent Card
description: Field contract and authoring discipline for agent cards — the single source of truth
version: 1
---

# Agent Card

## 职责

An agent card is the complete dossier of one entity: characters, factions, locations,
artifacts, rules and abilities all use it. Two consumers read the same dossier — the
simulation engine reasons about behaviour from it, and the writer drafts prose from it.
So every field wants **concrete facts you can act on**, not stacked labels.

This file is the single source of truth for the agent-card contract. Worldview, character
design, derived sub-agents and newly introduced agents in a chapter all inject this file;
none of them restates the field contract in its own prompt.

## 规范

### Completeness: write what the context supports, leave the rest empty

- Record only facts supported by the confirmed context (worldview, outline, chapter plan, prose).
- Fields that are unmentioned or inapplicable **may be empty or omitted**, and the card is still
  emitted — a one-sentence dossier is still a dossier.
- Never invent awareness, personality, history, abilities or relationships to fill the template.
- Never write placeholders such as "none", "n/a" or "unknown": write something concrete, or leave the field empty.
- `name` must be echoed exactly; it is the card's identity and cannot be omitted.

> Storage validation requires only `name`; every other field may be empty and partial cards are
> kept, not dropped. So when a field cannot be filled, the correct action is to **leave it empty**,
> not to withhold the whole card.

### Tier discipline

- `major`: core plot agents (protagonist, main antagonist, key faction representatives, key concepts).
  Detailed dossier — origin, mechanism, limits, relationships and evolution.
- `minor`: everything else. Concise dossier — each field short and specific.
- Detail level follows tier only; it has nothing to do with whether the entity is a person.

### Kind: entity category

Record `kind` separately: character, organization, faction, location, artifact, ability, concept, rule, event, resource or creature. New categories are allowed. Never put an entity category into `type`.

### Type: plot role

protagonist / antagonist / faction_leader / ally_mentor / supporting /
media / specialist / public / background

`type` is an open plot role, distinct from `kind` and major/minor tier. Locations and artifacts typically use background; organizations typically use faction_leader. New plot roles are allowed; keep newly observed attributes as their own fields.

For a character, record their actual role in this novel, such as protagonist, antagonist, supporting character, ally, or background character. Record occupations and temperament in the tags.

### flow_tags: character tags

- For each character card, extract searchable tags from this novel's setting, outlines, character design and prose. Use a separate short phrase for each supported identity or occupation, personality, pattern of behaviour, archetype, or genre trait that applies to the character.
- Examples include wandering swordsman and feudal lord for identity, and hot-blooded, dark, or self-sacrificing for behaviour. These are examples. Add vocabulary grounded in the novel. Characters with different plot roles can share these traits.
- Use established character choices, actions or explicit facts as evidence. The tone of the novel alone does not establish a character's personality. A briefly appearing character can still have a known occupation. Omit traits the source does not support.
- Reuse equivalent short tags already used in the novel when available. Merge duplicates and synonyms. For non-character entities, record only applicable setting tags.

### plot_weight reference

protagonist 99 / antagonist 90 / faction_leader 80 / ally_mentor 70 / supporting 55 /
media 60 / specialist 60 / public 15 / background 20.
It is only used for ordering (who gets a dossier first, who gets derived); an imprecise value
never costs the card its place.

### Non-character entities reuse the same fields

Locations, factions, artifacts, rules, abilities and concepts use the same fields with shifted
meanings. **Do not anthropomorphise them just to fill a field**:

- persona: definition and characteristics
- appearance: form, spatial structure or manifestation
- goal: purpose or function
- conflict: limits, costs and related tensions
- abilities: functions and operating rules
- relationships: ownership and linked settings
- growth: formation, evolution or state change

The personality, psychology and character-arc requirements of the character-design Skill do not
apply to non-character entities.

## 输出

JSON field structure (extension fields welcome):

```json
{"roles":[{"tier":"major|minor","name":"name","kind":"character","type":"open category","persona":"identity + temperament + how they act","appearance":"appearance","bio":"2-3 sentences: identity, background, situation; prefer under 500 characters, not a hard limit","goal":"what they want","conflict":"who or what blocks them","abilities":"abilities and key resources","relationships":"ties to people and factions","growth":"character arc when known, empty when not","plot_weight":55,"flow_tags":["character tag"]}]}
```

Write every string in English.
