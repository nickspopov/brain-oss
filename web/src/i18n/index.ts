// The active UI strings. Only English for now; a new locale is one more `Strings` object.
// `en.ts` holds the shared strings and imports one file per UI v2 area (`en/today.ts`, `en/library.ts`, `en/people.ts`,
// `en/manage.ts`), each owned by the item that builds that area (spec §10.1).
import { en, type Strings } from './en';

export const tx: Strings = en;
export type { Strings };
