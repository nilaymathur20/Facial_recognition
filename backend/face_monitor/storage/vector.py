import numpy as np
import chromadb
import faiss
from face_monitor.config import CONFIG

class VectorStore:
    def __init__(self):
        self.chroma = chromadb.PersistentClient(path=CONFIG.CHROMA_DIR)
        self.collection = self.chroma.get_or_create_collection(
            name="signatures", 
            metadata={"hnsw:space": "cosine"}
        )
        # FAISS for ultra-fast in-memory matching
        # 512 dimensions for ArcFace
        self.index = faiss.IndexFlatIP(512) 
        self.sig_uuids = [] # Index matches the FAISS integer id
        self._load_into_faiss()

    def _load_into_faiss(self):
        data = self.collection.get(include=["embeddings"])
        if not data["ids"]:
            return
            
        self.sig_uuids = data["ids"]
        embs = np.array(data["embeddings"], dtype=np.float32)
        # Assuming embeddings are already L2 normalized before insert
        self.index.add(embs)

    def rebuild_faiss(self):
        """Clears and rebuilds the FAISS index from ChromaDB."""
        self.index = faiss.IndexFlatIP(512)
        self.sig_uuids = []
        self._load_into_faiss()

    def add_signature(self, sig_id: str, cluster_id: str, embedding: np.ndarray):
        """Adds a signature to both Chroma and FAISS."""
        # 1. Add to Chroma
        self.collection.add(
            ids=[sig_id],
            embeddings=[embedding.tolist()],
            metadatas=[{"cluster_id": cluster_id}]
        )
        # 2. Add to FAISS
        self.index.add(np.array([embedding], dtype=np.float32))
        self.sig_uuids.append(sig_id)

    def search(self, embedding: np.ndarray, threshold: float):
        """
        Searches FAISS for the nearest match.
        Returns (sig_id, cluster_id, similarity) or (None, None, 0.0)
        """
        if self.index.ntotal == 0:
            return None, None, 0.0
            
        D, I = self.index.search(np.array([embedding], dtype=np.float32), 1)
        similarity = float(D[0][0])
        idx = I[0][0]
        
        if idx != -1 and similarity >= threshold:
            sig_id = self.sig_uuids[idx]
            # Fetch cluster metadata from Chroma
            meta = self.collection.get(ids=[sig_id], include=["metadatas"])
            cluster_id = meta["metadatas"][0]["cluster_id"]
            return sig_id, cluster_id, similarity
            
        return None, None, similarity

    def get_signatures_for_cluster(self, cluster_id: str):
        """Finds all signatures belonging to a specific cluster via Chroma metadata."""
        data = self.collection.get(where={"cluster_id": cluster_id})
        return data["ids"]

    def update_cluster_for_signatures(self, sig_ids: list, new_cluster_id: str):
        """Updates the cluster_id metadata in ChromaDB for specific signatures."""
        if not sig_ids:
            return
        metadatas = [{"cluster_id": new_cluster_id} for _ in sig_ids]
        self.collection.update(ids=sig_ids, metadatas=metadatas)

    def delete_signatures(self, sig_ids: list):
        """Removes signatures from Chroma and rebuilds FAISS."""
        if not sig_ids:
            return
        self.collection.delete(ids=sig_ids)
        self.rebuild_faiss()

vector_store = VectorStore()
