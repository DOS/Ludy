// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight media blob source context and object-URL loader for Social thumbnails (#372, #624, #9951), kept apart
// from the full composer media field so lightweight screens (such as SocialCalendar) do not pull in upload/crop/stock
// modules.
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState } from 'react';
import { fetchFile } from '../lib/api.ts';

// Where the previews get a file's bytes: the signed-in API, or the client review page's token-scoped route (#624).
export const FileSource = createContext<{ key: string; fetch: (fileId: string) => Promise<Blob> }>({
  key: 'social-media',
  fetch: fetchFile,
});

// A stored image, fetched once per file while it is shown (the bytes of a file id never change). Each thumbnail makes
// its own object URL and revokes it when it goes away. enabled false: nothing is fetched (a document shows a card).
export function useImageUrl(fileId: string, enabled = true) {
  const source = useContext(FileSource);
  const blob = useQuery({ queryKey: [source.key, fileId], queryFn: () => source.fetch(fileId), staleTime: Infinity, enabled });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob.data) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(blob.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob.data]);
  return { url, isLoading: blob.isLoading };
}

// A PDF (#1119), which LinkedIn posts as a document: shown as a card, never fetched to be drawn.
export const isDocument = (mime: string | null | undefined) => mime === 'application/pdf';
