"""
migrate_chroma_to_mysql.py

One-time migration: ChromaDB -> MySQL embeddings table.

Usage:
    cd backend
    python migrate_chroma_to_mysql.py

Reads every embedding from ChromaDB and writes it to MySQL.
Idempotent: existing embedding ids are ignored by db.save_embedding().
"""

import sys
from pathlib import Path

import numpy as np

from face_monitor.config import CONFIG
from face_monitor.storage import db


def migrate():
    chroma_path = Path(CONFIG.CHROMA_DIR)
    if not chroma_path.exists():
        print(f"ChromaDB directory missing: {chroma_path}")
        print("Nothing was migrated. No files were deleted.")
        sys.exit(1)

    try:
        import chromadb
    except ImportError:
        print("chromadb is not installed. Install it before running this migration.")
        sys.exit(1)

    db.init_db()

    try:
        client = chromadb.PersistentClient(path=str(chroma_path))
        collection = client.get_collection(name="signatures")
        data = collection.get(include=["embeddings", "metadatas"])
    except Exception as e:
        print(f"Could not read ChromaDB collection 'signatures': {e}")
        print("Nothing was migrated. No files were deleted.")
        sys.exit(1)

    ids = data.get("ids") or []
    embeddings = data.get("embeddings")
    metadatas = data.get("metadatas") or []
    if embeddings is None:
        embeddings = []

    migrated = 0
    skipped = 0
    failed = 0

    for idx, sig_id in enumerate(ids):
        try:
            meta = metadatas[idx] if idx < len(metadatas) else None
            emb = embeddings[idx] if idx < len(embeddings) else None
            cluster_id = (meta or {}).get("cluster_id")

            if not sig_id or not cluster_id or emb is None:
                skipped += 1
                continue

            arr = np.asarray(emb, dtype=np.float32)
            if arr.shape != (512,):
                print(f"Skipping {sig_id}: invalid embedding shape {arr.shape}")
                skipped += 1
                continue

            if db.save_embedding(sig_id, cluster_id, arr):
                migrated += 1
            else:
                failed += 1

            if (idx + 1) % 100 == 0:
                print(f"Processed {idx + 1}/{len(ids)} rows...")
        except Exception as e:
            print(f"Failed to migrate {sig_id}: {e}")
            failed += 1

    try:
        from face_monitor.storage.vector import vector_store
        vector_store.rebuild_faiss()
        mysql_count = len(db.load_all_embeddings())
        faiss_count = vector_store.index.ntotal
        print(f"FAISS rebuild check: MySQL={mysql_count}, FAISS={faiss_count}")
    except Exception as e:
        print(f"Migration rows copied, but FAISS rebuild check failed: {e}")
        failed += 1

    print(f"Migrated: {migrated}")
    print(f"Skipped:  {skipped}")
    print(f"Failed:   {failed}")

    if failed:
        print("Migration finished with failures. Review the messages above.")
        sys.exit(1)

    print("Migration complete. You can now delete ./data/chroma after you verify the app.")


if __name__ == "__main__":
    migrate()
