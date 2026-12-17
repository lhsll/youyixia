import type { DynamicTypeSize } from 'scripting'
/** iOS body point sizes; keep WebKit and attributed native fallback in the same environment. */
export const READER_BODY_SIZE: Record<DynamicTypeSize, number> = { xSmall: 14, small: 15, medium: 16, large: 17, xLarge: 19, xxLarge: 21, xxxLarge: 23, accessibility1: 28, accessibility2: 33, accessibility3: 40, accessibility4: 47, accessibility5: 53 }
