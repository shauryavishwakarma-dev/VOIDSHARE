import { zipSync, type Zippable } from 'fflate';

export async function bundleFilesToZip(files: File[]): Promise<File> {
  if (files.length === 1) {
    return files[0];
  }

  const entries: Zippable = {};
  const usedNames = new Set<string>();

  for (const file of files) {
    let name = file.name || 'file';
    if (usedNames.has(name)) {
      const dotIdx = name.lastIndexOf('.');
      const base = dotIdx > 0 ? name.slice(0, dotIdx) : name;
      const ext = dotIdx > 0 ? name.slice(dotIdx) : '';
      let counter = 2;
      while (usedNames.has(`${base} (${counter})${ext}`)) {
        counter += 1;
      }
      name = `${base} (${counter})${ext}`;
    }
    usedNames.add(name);
    const bytes = new Uint8Array(await file.arrayBuffer());
    // Store uncompressed (level 0) for fast bundling of media/archives
    entries[name] = [bytes, { level: 0 }];
  }

  const zipped = zipSync(entries, { level: 0 });
  const copy = new Uint8Array(zipped.byteLength);
  copy.set(zipped);

  return new File([copy], `voidshare-${files.length}-files.zip`, {
    type: 'application/zip',
  });
}
