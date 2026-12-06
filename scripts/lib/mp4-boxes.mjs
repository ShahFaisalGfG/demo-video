import fs from 'node:fs';

const CONTAINERS = new Set(['moov', 'trak', 'edts', 'mdia']);

/** Read box headers in [start, end) of an open file; returns { type, start, size, header } entries. */
function boxes(fd, start, end) {
  const found = [];
  const header = Buffer.alloc(16);
  let offset = start;
  while (offset + 8 <= end) {
    fs.readSync(fd, header, 0, 16, offset);
    let size = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    let headerSize = 8;
    if (size === 1) {
      size = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize) break;
    found.push({ type, start: offset, size, header: headerSize });
    offset += size;
  }
  return found;
}

/** Read the entries of one elst box: segment duration and media time for each edit. */
function editEntries(fd, box) {
  const body = Buffer.alloc(box.size - box.header);
  fs.readSync(fd, body, 0, body.length, box.start + box.header);
  const version = body[0];
  const count = body.readUInt32BE(4);
  const entries = [];
  let offset = 8;
  for (let index = 0; index < count && offset < body.length; index += 1) {
    if (version === 1) {
      entries.push({ duration: Number(body.readBigUInt64BE(offset)), mediaTime: Number(body.readBigInt64BE(offset + 8)) });
      offset += 20;
    } else {
      entries.push({ duration: body.readUInt32BE(offset), mediaTime: body.readInt32BE(offset + 4) });
      offset += 12;
    }
  }
  return entries;
}

/**
 * Describe the MP4 layout that upload services care about: whether the index (moov) precedes the media (faststart)
 * and which tracks carry edit lists that change playback, meaning more than one edit or an empty edit.
 */
export function mp4Layout(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const top = boxes(fd, 0, fs.fstatSync(fd).size);
    const moov = top.find((box) => box.type === 'moov');
    const mdat = top.find((box) => box.type === 'mdat');
    const editedTracks = [];
    let tracks = 0;
    const walk = (box, track) => {
      for (const child of boxes(fd, box.start + box.header, box.start + box.size)) {
        if (child.type === 'elst') {
          const entries = editEntries(fd, child);
          if (entries.length > 1 || entries.some((entry) => entry.mediaTime === -1)) editedTracks.push({ track, entries });
        } else if (CONTAINERS.has(child.type)) {
          walk(child, child.type === 'trak' ? ++tracks : track);
        }
      }
    };
    if (moov) walk(moov, 0);
    return { faststart: Boolean(moov && mdat && moov.start < mdat.start), editedTracks };
  } finally {
    fs.closeSync(fd);
  }
}
