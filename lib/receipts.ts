import * as DocumentPicker from 'expo-document-picker';
import { Linking, Platform } from 'react-native';
import { supabase } from './supabase';
import { requestId } from './money';
import { rpc } from './wallet';

export const RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'];
const MAX_BYTES = 5 * 1024 * 1024;
const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' };
const bucket = () => supabase.storage.from('receipts');

/**
 * Lets the person choose a photo or PDF, uploads it to the private receipts bucket at
 * <group>/<expense>/<random name>, attaches it to the expense, and removes the previous file.
 * Returns false if the person cancelled.
 */
export async function attachReceipt(gid: string, eid: string, previous?: string | null): Promise<boolean> {
  const picked = await DocumentPicker.getDocumentAsync({ type: RECEIPT_TYPES, copyToCacheDirectory: true, multiple: false });
  if (picked.canceled || !picked.assets?.length) return false;
  const asset = picked.assets[0];
  const type = asset.mimeType || asset.file?.type || '';
  if (!RECEIPT_TYPES.includes(type)) throw new Error('Choose a JPEG, PNG, WebP, HEIC photo or a PDF.');
  const body: Blob = asset.file ?? await (await fetch(asset.uri)).blob();
  if ((asset.size ?? body.size) > MAX_BYTES) throw new Error('Choose a file of 5 MB or less.');
  const path = `${gid}/${eid}/${requestId()}.${EXTENSIONS[type]}`;
  const { error } = await bucket().upload(path, body, { contentType: type, upsert: false });
  if (error) throw new Error('The receipt could not be uploaded. Please try again.');
  try { await rpc('wallet_set_receipt', { gid, eid, object_path: path, content_type: type }); }
  catch (err) { await bucket().remove([path]); throw err; }
  if (previous && previous !== path) await bucket().remove([previous]);
  return true;
}

export async function removeReceipt(gid: string, eid: string, path: string) {
  await rpc('wallet_set_receipt', { gid, eid, object_path: null, content_type: null });
  await bucket().remove([path]);
}

/** Opens a short-lived link to the receipt; the file itself is never public. */
export async function openReceipt(path: string) {
  const { data, error } = await bucket().createSignedUrl(path, 120);
  if (error || !data?.signedUrl) throw new Error('The receipt could not be opened. Please try again.');
  if (Platform.OS === 'web' && typeof window !== 'undefined') window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
  else await Linking.openURL(data.signedUrl);
}
