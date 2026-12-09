/**
 * Detecting that the PHONE unpaired this desktop (it deletes keystore.sealed.viewer, see the
 * hopmap Pairing.unpair). Forgetting a phone's key is destructive, so it only happens when the
 * unpair is certain, never on a network error, a 5xx, or a transient 404.
 */

/**
 * @param {object} o
 * @param {boolean} o.storeListed  the scan succeeded and lists this phone's folder
 * @param {boolean} o.sealedListed the scan lists keystore.sealed.viewer in that folder
 * @param {() => Promise<number>} o.probe  direct request of the sealed file; resolves to the HTTP status
 *        (rejects on a network error)
 * @returns {Promise<boolean>} true only if the folder is there, the file is not listed, and a second,
 *          direct request answers exactly 404
 */
export async function isCertainlyUnpaired({ storeListed, sealedListed, probe }) {
  if (!storeListed || sealedListed) return false;
  try {
    return (await probe()) === 404;
  } catch (e) {
    return false;
  }
}
