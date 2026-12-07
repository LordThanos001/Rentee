import { FileContentEncoder } from './file-content-encoder.ts';

const encoder = new FileContentEncoder({ pdfMode: 'text', image: false });

/**
 * A document's text, read by the file encoder's PDF, Word, Excel and text codecs. Rejects when no
 * codec reads the filename's extension or the media type, or when the bytes do not decode.
 */
export async function extractDocumentText(document: {
  /** Base64 bytes. */
  data: string;
  filename: string;
  mediaType: string;
}): Promise<string> {
  const encoded = await encoder.encode({
    name: document.filename,
    type: document.mediaType,
    data: document.data,
    updateTms: 0,
  });
  const texts = encoded.llmEncoded.map((piece) => {
    if (piece.contentType === 'text' || piece.contentType === 'json') {
      return piece.data;
    }
    throw new Error(`${document.filename} decoded to ${piece.contentType}, not text`);
  });
  return texts.join('\n');
}
