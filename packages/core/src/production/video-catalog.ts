export interface ProductionVideoModel {
  readonly id: string; readonly label: string; readonly protocol: "grok-video" | "agnes-video" | "metaso-minimax-video" | "local-h3";
  /** Supported by this adapter's protocol, not proof of this account's generation entitlement. */
  readonly supportsReferenceImage: boolean;
  readonly durationRange: { readonly min: number; readonly max: number };
  readonly resolutions: readonly string[];
  /** Some video protocols vary the allowed duration by output resolution. */
  readonly resolutionDurationRanges?: Readonly<Record<string, { readonly min: number; readonly max: number }>>;
  readonly referenceAspectRatio: "source_image" | "requested";
  readonly generationModes?: readonly ("text" | "keyframe" | "reference")[];
  readonly aspectRatios?: readonly string[];
  readonly note?: string;
  readonly videoInput?: {readonly kind:"edit"|"reference";readonly maxSourceDurationSeconds:number;readonly inheritsSourceSpecs:boolean;readonly requiresPublicUrl:boolean};
}
export interface ProductionVideoModelCatalog {
  readonly service: string; readonly models: readonly ProductionVideoModel[];
  readonly unsupportedModels: readonly string[]; readonly message?: string;
  readonly defaultResolution?: string;
  readonly nativeDimensions?: Readonly<Record<string, Readonly<Record<string, readonly [number, number]>>>>;
}