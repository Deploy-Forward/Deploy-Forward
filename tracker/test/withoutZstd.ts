/**
 * Side-effect module: makes this process look like a Node without built-in zstd
 * decompression (Node 20, which package.json still allows).
 *
 * Import it FIRST, before anything from ../src, so the tracker's one-time feature
 * detection sees the functions missing whichever way it imports node:zlib.
 * `zstdCompressSync` is left in place so a test can still build a compressed fixture.
 */
import zlib from "node:zlib";
import { syncBuiltinESMExports } from "node:module";

for (const name of ["createZstdDecompress", "zstdDecompress", "zstdDecompressSync"]) {
  delete (zlib as unknown as Record<string, unknown>)[name];
}
syncBuiltinESMExports();
