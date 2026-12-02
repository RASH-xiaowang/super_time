import type { UnifiedSearchFavorite, UnifiedSearchMoment } from '../types.ts';
import type { DomainFailure, TimeRange, UnifiedSearchOptions } from './unified-search-shared.ts';
export declare function searchMoments(sink: DomainFailure[], decryptedDir: string, q: string, cap: number, range?: TimeRange, username?: string, opts?: UnifiedSearchOptions): UnifiedSearchMoment[];
/** Favorites by content LIKE (fav_db_item in favorite.db); empty query = recent list. */
export declare function searchFavorites(sink: DomainFailure[], decryptedDir: string, q: string, cap: number, range?: TimeRange, username?: string, opts?: UnifiedSearchOptions): UnifiedSearchFavorite[];
/** Files by file_name LIKE across hardlink tables (empty query = recent files). */
