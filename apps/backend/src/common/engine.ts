export const ENGINES = ['postgres', 'mysql'] as const;
export type Engine = (typeof ENGINES)[number];
