// Event payload types for the 4 events fired by `GraphKMStore` (D-16).
//
// Plan 04 wires the actual emitter on `GraphKMStore extends EventEmitter`.
// The payload shapes are net-new to KM-Core — neither OKM nor B exposes
// typed events on its store — and are referenced from 37-PATTERNS
// §src/events/types.ts.
//
// Event names: 'entity:put' | 'entity:delete' | 'relation:added' | 'relation:removed'
// (decided in D-16; consumers may subscribe via Node's EventEmitter API).

import type { Entity, Relation } from '../types/entity.js';

export interface EntityPutEvent {
  entity: Entity;
}

export interface EntityDeleteEvent {
  id: string;
  /**
   * The entity as it was just before it was removed. The node is gone when
   * the event fires, so a consumer that must clean up what it keyed by other
   * fields (e.g. a vector index keyed by `legacyId`) can only learn them here.
   */
  entity?: Entity;
}

export interface RelationAddedEvent {
  relation: Relation;
}

export interface RelationRemovedEvent {
  relation: Relation;
}
