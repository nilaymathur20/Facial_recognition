import threading

import faiss
import numpy as np

from face_monitor.storage import db


class VectorStore:
    """FAISS index as a speed cache over the MySQL embeddings table.

    MySQL is the source of truth. FAISS is rebuilt from MySQL on startup
    and kept in sync on every write.
    """

    def __init__(self):
        self.index = faiss.IndexFlatIP(512)
        self.sig_uuids = []
        self._sig_to_cluster: dict[str, str] = {}
        self._lock = threading.RLock()
        self._load_into_faiss()

    @staticmethod
    def _normalise(embedding: np.ndarray) -> np.ndarray | None:
        try:
            emb = np.asarray(embedding, dtype=np.float32).copy()
            if emb.shape != (512,):
                return None
            norm = np.linalg.norm(emb)
            if norm > 0:
                emb = emb / norm
            return emb.astype(np.float32)
        except Exception:
            return None

    def _load_into_faiss(self):
        """Rebuild FAISS from MySQL embeddings table on startup."""
        rows = db.load_all_embeddings()
        with self._lock:
            self.index = faiss.IndexFlatIP(512)
            self.sig_uuids = []
            self._sig_to_cluster = {}

            if not rows:
                return

            embeddings = []
            for row in rows:
                emb = self._normalise(row['embedding'])
                if emb is None:
                    print(f"VectorStore skipped invalid embedding {row.get('id')}")
                    continue
                sig_id = row['id']
                self.sig_uuids.append(sig_id)
                self._sig_to_cluster[sig_id] = row['cluster_id']
                embeddings.append(emb)

            if embeddings:
                self.index.add(np.vstack(embeddings).astype(np.float32))

    def rebuild_faiss(self):
        """Wipe and rebuild FAISS from MySQL."""
        self._load_into_faiss()

    def add_signature(self, sig_id: str, cluster_id: str,
                      embedding: np.ndarray, quality: float = 0.5):
        """Write to MySQL first, then add to FAISS."""
        emb = self._normalise(embedding)
        if emb is None:
            print(f"add_signature skipped invalid embedding {sig_id}")
            return False

        if not db.save_embedding(sig_id, cluster_id, embedding, quality):
            return False

        with self._lock:
            if sig_id in self._sig_to_cluster:
                self._sig_to_cluster[sig_id] = cluster_id
                self.rebuild_faiss()
                return True
            self.index.add(np.array([emb], dtype=np.float32))
            self.sig_uuids.append(sig_id)
            self._sig_to_cluster[sig_id] = cluster_id
        return True

    def search(self, embedding: np.ndarray,
               threshold: float) -> tuple[str | None, str | None, float]:
        """FAISS search, then resolve cluster_id from in-memory MySQL metadata."""
        emb = self._normalise(embedding)
        if emb is None:
            return None, None, 0.0

        with self._lock:
            if self.index.ntotal == 0:
                return None, None, 0.0

            distances, indices = self.index.search(np.array([emb], dtype=np.float32), 1)
            similarity = float(distances[0][0])
            idx = int(indices[0][0])

            if idx == -1 or idx >= len(self.sig_uuids):
                return None, None, similarity

            sig_id = self.sig_uuids[idx]
            cluster_id = self._sig_to_cluster.get(sig_id)
            if cluster_id and similarity >= threshold:
                return sig_id, cluster_id, similarity
            return None, None, similarity

    def get_signatures_for_cluster(self, cluster_id: str) -> list[str]:
        """Return all sig_ids for a cluster from MySQL."""
        return [row['id'] for row in db.load_embeddings_for_cluster(cluster_id)]

    def update_cluster_for_signatures(self, sig_ids: list[str], new_cluster_id: str):
        """Reassign embeddings to a different cluster."""
        if not sig_ids:
            return True
        if not db.reassign_embeddings(sig_ids, new_cluster_id):
            self.rebuild_faiss()
            return False
        with self._lock:
            for sig_id in sig_ids:
                if sig_id in self._sig_to_cluster:
                    self._sig_to_cluster[sig_id] = new_cluster_id
        return True

    def delete_signatures(self, sig_ids: list[str]):
        """Delete from MySQL, then rebuild FAISS."""
        if not sig_ids:
            return True
        if not db.delete_embeddings(sig_ids):
            self.rebuild_faiss()
            return False
        self.rebuild_faiss()
        return True

    def get_all_embeddings_grouped(self) -> dict[str, np.ndarray]:
        """Return { cluster_id: ndarray(N, 512) } from MySQL."""
        grouped: dict[str, list[np.ndarray]] = {}
        for row in db.load_all_embeddings():
            emb = self._normalise(row['embedding'])
            if emb is None:
                continue
            grouped.setdefault(row['cluster_id'], []).append(emb)
        return {
            cluster_id: np.vstack(embeddings).astype(np.float32)
            for cluster_id, embeddings in grouped.items()
        }

    def get_all_embeddings(self) -> dict[str, tuple[np.ndarray, str]]:
        """Return { sig_id: (embedding, cluster_id) } from MySQL."""
        result = {}
        for row in db.load_all_embeddings():
            emb = self._normalise(row['embedding'])
            if emb is None:
                continue
            result[row['id']] = (emb, row['cluster_id'])
        return result

    def recluster(self, threshold: float = 0.50) -> list:
        """Centroid-based offline re-clustering."""
        grouped = self.get_all_embeddings_grouped()
        cluster_ids = list(grouped.keys())

        if len(cluster_ids) < 2:
            return []

        centroids: dict = {}
        for cid, embs in grouped.items():
            c = embs.mean(axis=0).astype(np.float32)
            norm = np.linalg.norm(c)
            centroids[cid] = (c / norm if norm > 0 else c, len(embs))

        merges = []
        merged_sources: set = set()

        for i in range(len(cluster_ids)):
            for j in range(i + 1, len(cluster_ids)):
                cid_i = cluster_ids[i]
                cid_j = cluster_ids[j]

                if cid_i in merged_sources or cid_j in merged_sources:
                    continue

                vec_i, size_i = centroids[cid_i]
                vec_j, size_j = centroids[cid_j]
                sim = float(np.dot(vec_i, vec_j))

                if sim >= threshold:
                    if size_i >= size_j:
                        target, source = cid_i, cid_j
                    else:
                        target, source = cid_j, cid_i

                    sig_ids = self.get_signatures_for_cluster(source)
                    if sig_ids and not self.update_cluster_for_signatures(sig_ids, target):
                        continue

                    merged_sources.add(source)
                    merges.append((source, target, round(sim, 4)))

        if merges:
            self.rebuild_faiss()

        return merges

    def find_duplicate_suggestions(self, threshold: float = 0.50) -> list:
        """Finds potential duplicate clusters by comparing centroids, returning a list of suggestions."""
        grouped = self.get_all_embeddings_grouped()
        cluster_ids = list(grouped.keys())

        if len(cluster_ids) < 2:
            return []

        centroids = {}
        for cid, embs in grouped.items():
            c = embs.mean(axis=0).astype(np.float32)
            norm = np.linalg.norm(c)
            centroids[cid] = c / norm if norm > 0 else c

        suggestions = []
        for i in range(len(cluster_ids)):
            for j in range(i + 1, len(cluster_ids)):
                cid_i = cluster_ids[i]
                cid_j = cluster_ids[j]

                vec_i = centroids[cid_i]
                vec_j = centroids[cid_j]
                sim = float(np.dot(vec_i, vec_j))

                if sim >= threshold:
                    # Sort IDs for consistency
                    id_a, id_b = sorted([cid_i, cid_j])
                    suggestions.append((id_a, id_b, round(sim, 4)))

        return suggestions


vector_store = VectorStore()
