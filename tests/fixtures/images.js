export const pngImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64"
);

export const animatedGif = Buffer.from(
  "R0lGODlhAgABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgABAAAIBQABAAgIACH5BAEUAAEALAAAAAACAAEAgQAA/wAAAAAAAAAAAAgFAAEACAgAOw==",
  "base64"
);

// Decoders stop at the PNG end marker, so trailing bytes tell fixture images apart.
export function pngWithTrailer(trailer) {
  return Buffer.concat([pngImage, Buffer.from(trailer)]);
}
