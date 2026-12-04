import type { DownloadClientKind } from "@/types";

export interface AddTorrentResult {
  /** True when the client already had this torrent. */
  duplicate: boolean;
  name?: string;
  /** Lower-case hex info-hash, used to follow the download to completion. */
  hash?: string;
}

/** What the library import needs to know about a torrent in the client. */
export interface TorrentProgress {
  hash: string;
  /** Top-level file or folder name inside `savePath`. */
  name: string;
  /** Directory the client stores the torrent in, as the client sees it. */
  savePath: string;
  /** All wanted data is on disk (the torrent may still be seeding). */
  complete: boolean;
}

export interface DownloadClient {
  readonly kind: DownloadClientKind;
  /** Add a torrent by URL, downloading into `downloadDir` (a path on the client's side). */
  addTorrent(torrentUrl: string, downloadDir: string): Promise<AddTorrentResult>;
  /** Look a torrent up by info-hash. Resolves null when the client does not have it. */
  getTorrent(hash: string): Promise<TorrentProgress | null>;
}
