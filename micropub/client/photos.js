/** Getting photos ready to send, and keeping a draft's pictures on the phone. */

// Same as LONG_EDGE in micropub/media.js.
const LONG_EDGE = 2400;

/** To show in the list: dozens of full-size ones can exhaust a phone. */
export const thumbnail = (picture) => shrink(picture, 320);

/**
 * A smaller copy. Being redrawn, it holds the picture and nothing else: the
 * place, time and camera never leave the phone.
 */
export async function shrink(file, longEdge = LONG_EDGE) {
  const picture = await createImageBitmap(file).catch(() => {
    throw new Error(`${file.name} can’t be read as a photo.`);
  });
  const scale = Math.min(1, longEdge / Math.max(picture.width, picture.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(picture.width * scale);
  canvas.height = Math.round(picture.height * scale);

  const context = canvas.getContext('2d');
  context.fillStyle = 'white'; // see-through areas would turn black in a JPEG
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  canvas.width = canvas.height = 0; // iPhones limit what all canvases hold, and free them late
  if (!blob) throw new Error(`${file.name} is too large for this phone to resize.`);
  return blob;
}

// localStorage only holds text, so a draft's pictures go in IndexedDB: as bytes,
// because Safari doesn't always keep a Blob.

function inStore(mode, use) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open('draft', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('pictures');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      const transaction = database.transaction('pictures', mode);
      const request = use(transaction.objectStore('pictures'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      database.close(); // once the transaction is done
    };
  });
}

/** If this fails (a full phone, say) the photo can still be posted, just not reopened. */
export async function keepPicture(id, blob) {
  const bytes = await blob.arrayBuffer();
  await inStore('readwrite', (store) => store.put(bytes, id)).catch((error) => console.error(error));
}

export async function recallPicture(id) {
  const bytes = await inStore('readonly', (store) => store.get(id)).catch(() => null);
  return bytes && new Blob([bytes], { type: 'image/jpeg' });
}

export const forgetPicture = (id) =>
  inStore('readwrite', (store) => store.delete(id)).catch((error) => console.error(error));
