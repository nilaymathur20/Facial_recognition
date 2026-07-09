import pymysql
import uuid
import hashlib
import numpy as np
from datetime import datetime
from face_monitor.config import CONFIG
from dotenv import load_dotenv
from pathlib import Path
import os
from face_monitor.utils.files import normalize_face_filename, resolve_face_image

# Load environment variables
env_path = Path(__file__).parent.parent.parent / ".env"
load_dotenv(dotenv_path=env_path)

def get_conn():
    return pymysql.connect(
        host=CONFIG.MYSQL_HOST,
        user=CONFIG.MYSQL_USER,
        password=CONFIG.MYSQL_PASSWORD,
        database=CONFIG.MYSQL_DB,
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=True,
        connect_timeout=5,
    )

def init_db():
    temp_conn = None
    conn = None
    try:
        # First connect without DB to create it if it doesn't exist
        temp_conn = pymysql.connect(
            host=CONFIG.MYSQL_HOST,
            user=CONFIG.MYSQL_USER,
            password=CONFIG.MYSQL_PASSWORD,
            autocommit=True,
            connect_timeout=5,
        )
        with temp_conn.cursor() as cur:
            cur.execute(f"CREATE DATABASE IF NOT EXISTS {CONFIG.MYSQL_DB}")
        temp_conn.close()
        temp_conn = None

        # Now connect to the DB and create tables
        conn = get_conn()
        with conn.cursor() as cur:

            cur.execute("""
        CREATE TABLE IF NOT EXISTS clusters (
            id VARCHAR(255) PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            is_confirmed BOOLEAN DEFAULT 0,
            created_at DATETIME
        )
    """)

            cur.execute("""
        CREATE TABLE IF NOT EXISTS sessions (
            id VARCHAR(255) PRIMARY KEY,
            device_id VARCHAR(255) NOT NULL,
            start_time DATETIME NOT NULL,
            end_time DATETIME
        )
    """)

            cur.execute("""
        CREATE TABLE IF NOT EXISTS detections (
            id VARCHAR(255) PRIMARY KEY,
            session_id VARCHAR(255) NOT NULL,
            cluster_id VARCHAR(255) NOT NULL,
            timestamp DATETIME NOT NULL,
            score FLOAT NOT NULL,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY (cluster_id) REFERENCES clusters(id) ON DELETE CASCADE
        )
    """)

            # NEW TABLE
            cur.execute("""
        CREATE TABLE IF NOT EXISTS users (
            id VARCHAR(255) PRIMARY KEY,
            username VARCHAR(100) UNIQUE NOT NULL,
            password VARCHAR(255) NOT NULL,
            role VARCHAR(20) NOT NULL,
            display_name VARCHAR(255) DEFAULT NULL
        )
    """)

            try:
                cur.execute("ALTER TABLE users ADD COLUMN display_name VARCHAR(255) DEFAULT NULL")
            except Exception:
                pass

            # Preserve the application's existing local development accounts
            # while making admin authorization and display-name lookups DB-backed.
            # Stable string IDs avoid collisions with older numeric user rows.
            default_users = [
                ("vm-admin", "admin", "Test@123", "admin"),
                ("vm-user", "user", "Test@123", "user"),
                ("vm-user1", "user1", "Test@123", "user"),
                ("vm-user2", "user2", "Test@123", "user"),
                ("vm-user3", "user3", "Test@123", "user"),
            ]
            cur.executemany(
                """
                INSERT IGNORE INTO users (id, username, password, role)
                VALUES (%s, %s, %s, %s)
                """,
                default_users,
            )

            cur.execute("""
        CREATE TABLE IF NOT EXISTS device_log (
            id VARCHAR(255) PRIMARY KEY,
            ip_address VARCHAR(50) NOT NULL,
            mac_address VARCHAR(20),
            canvas_fingerprint VARCHAR(64),
            fingerprint_hash VARCHAR(128) NOT NULL,
            screen_resolution VARCHAR(20),
            color_depth INT,
            timezone VARCHAR(100),
            language VARCHAR(20),
            platform VARCHAR(100),
            user_agent TEXT,
            cpu_cores INT,
            memory_gb FLOAT,
            webgl_renderer TEXT,
            touch_support BOOLEAN DEFAULT 0,
            first_seen DATETIME NOT NULL,
            last_seen DATETIME NOT NULL,
            visit_count INT DEFAULT 1,
            INDEX idx_fingerprint (fingerprint_hash),
            INDEX idx_ip (ip_address)
        )
    """)

            # Detection frames table for storing frame snapshots
            cur.execute("""
        CREATE TABLE IF NOT EXISTS detection_frames (
            id VARCHAR(255) PRIMARY KEY,
            detection_id VARCHAR(255) NOT NULL,
            frame_path VARCHAR(512),
            confidence_score FLOAT NOT NULL,
            face_bbox VARCHAR(255),
            created_at DATETIME NOT NULL,
            FOREIGN KEY (detection_id) REFERENCES detections(id) ON DELETE CASCADE,
            INDEX idx_detection_id (detection_id),
            INDEX idx_created_at (created_at)
        )
    """)

            # Session details for live monitoring
            cur.execute("""
        CREATE TABLE IF NOT EXISTS session_details (
            id VARCHAR(255) PRIMARY KEY,
            session_id VARCHAR(255) NOT NULL UNIQUE,
            user_id VARCHAR(255),
            is_admin BOOLEAN DEFAULT 0,
            status VARCHAR(50) DEFAULT 'active',
            last_frame_path VARCHAR(512),
            last_detection_time DATETIME,
            updated_at DATETIME,
            is_live BOOLEAN DEFAULT 0,
            frame_data_url LONGTEXT,
            detection VARCHAR(255),
            source VARCHAR(100),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            INDEX idx_session_id (session_id),
            INDEX idx_status (status)
        )
    """)

            cur.execute("""
        CREATE TABLE IF NOT EXISTS embeddings (
            id          VARCHAR(255) PRIMARY KEY,
            cluster_id  VARCHAR(255) NOT NULL,
            embedding   BLOB NOT NULL,
            quality     FLOAT NOT NULL DEFAULT 0.5,
            created_at  DATETIME NOT NULL,
            FOREIGN KEY (cluster_id) REFERENCES clusters(id) ON DELETE CASCADE,
            INDEX idx_cluster_id (cluster_id)
        )
    """)

            # Add columns if they do not exist
            try:
                cur.execute("ALTER TABLE session_details ADD COLUMN is_live BOOLEAN DEFAULT 0")
            except Exception:
                pass
            try:
                cur.execute("ALTER TABLE session_details ADD COLUMN frame_data_url LONGTEXT")
            except Exception:
                pass
            try:
                cur.execute("ALTER TABLE session_details ADD COLUMN detection VARCHAR(255)")
            except Exception:
                pass
            try:
                cur.execute("ALTER TABLE session_details ADD COLUMN source VARCHAR(100)")
            except Exception:
                pass
            try:
                cur.execute("ALTER TABLE detections ADD COLUMN metadata VARCHAR(1024) DEFAULT NULL")
            except Exception:
                pass

            # ── Strong grey zone: vote accumulation for auto-merge ─────────────
            cur.execute("""
        CREATE TABLE IF NOT EXISTS merge_votes (
            id VARCHAR(255) PRIMARY KEY,
            source_cluster_id VARCHAR(255) NOT NULL,
            target_cluster_id VARCHAR(255) NOT NULL,
            hit_count INT DEFAULT 1,
            best_score FLOAT NOT NULL,
            first_seen DATETIME NOT NULL,
            last_seen DATETIME NOT NULL,
            FOREIGN KEY (source_cluster_id) REFERENCES clusters(id) ON DELETE CASCADE,
            FOREIGN KEY (target_cluster_id) REFERENCES clusters(id) ON DELETE CASCADE,
            UNIQUE KEY uq_vote_pair (source_cluster_id, target_cluster_id),
            INDEX idx_source (source_cluster_id),
            INDEX idx_target (target_cluster_id)
        )
    """)

            # ── Weak grey zone: flagged pairs for manual admin review ──────────
            cur.execute("""
        CREATE TABLE IF NOT EXISTS duplicate_flags (
            id VARCHAR(255) PRIMARY KEY,
            cluster_id_a VARCHAR(255) NOT NULL,
            cluster_id_b VARCHAR(255) NOT NULL,
            best_score FLOAT NOT NULL,
            flagged_at DATETIME NOT NULL,
            status VARCHAR(20) DEFAULT 'pending',
            FOREIGN KEY (cluster_id_a) REFERENCES clusters(id) ON DELETE CASCADE,
            FOREIGN KEY (cluster_id_b) REFERENCES clusters(id) ON DELETE CASCADE,
            UNIQUE KEY uq_flag_pair (cluster_id_a, cluster_id_b),
            INDEX idx_status (status)
        )
    """)

        conn.commit()

    except Exception as e:
        print(f"Warning: Could not connect to MySQL. Ensure it is running. Error: {e}")
    finally:
        if conn:
            conn.close()
        if temp_conn:
            temp_conn.close()

def get_user(username):
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM users
                WHERE username = %s
                """,
                (username,)
            )
            user = cur.fetchone()
        return user
    finally:
        conn.close()


def get_all_users() -> list[dict]:
    """Return safe user records without password data."""
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT id, username, display_name, role
                    FROM users
                    ORDER BY username ASC
                """)
                return cur.fetchall()
        finally:
            conn.close()
    except Exception as e:
        print(f"get_all_users error: {e}")
        return []


def set_display_name(user_id: str, display_name: str | None) -> bool:
    """Set or clear a user's display name. Never raises."""
    try:
        normalized = display_name.strip() if display_name else None
        if not normalized:
            normalized = None
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                affected = cur.execute(
                    "UPDATE users SET display_name = %s WHERE id = %s",
                    (normalized, user_id),
                )
                if affected == 0:
                    cur.execute("SELECT id FROM users WHERE id = %s", (user_id,))
                    return cur.fetchone() is not None
            return True
        finally:
            conn.close()
    except Exception as e:
        print(f"set_display_name error for {user_id}: {e}")
        return False


def get_display_name(username: str) -> str:
    """Resolve a human-readable name, falling back safely to username."""
    if not username:
        return username
    try:
        user = get_user(username)
        return (user or {}).get("display_name") or username
    except Exception:
        return username


def compute_fingerprint_hash(ip: str, canvas_fp: str, user_agent: str) -> str:
    raw = f"{ip}:{canvas_fp}:{user_agent}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def log_device(device_data: dict) -> dict:
    """Insert a new device or update its visit timestamp and count."""
    device_id = str(uuid.uuid4())
    try:
        conn = get_conn()
        try:
            now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT id FROM device_log WHERE fingerprint_hash = %s LIMIT 1",
                    (device_data["fingerprint_hash"],),
                )
                existing = cur.fetchone()
                if existing:
                    cur.execute(
                        """
                        UPDATE device_log
                        SET last_seen = %s, visit_count = visit_count + 1,
                            mac_address = COALESCE(%s, mac_address)
                        WHERE id = %s
                        """,
                        (now, device_data.get("mac_address"), existing["id"]),
                    )
                    return {"is_new": False, "id": existing["id"]}

                cur.execute(
                    """
                    INSERT INTO device_log (
                        id, ip_address, mac_address, canvas_fingerprint,
                        fingerprint_hash, screen_resolution, color_depth,
                        timezone, language, platform, user_agent, cpu_cores,
                        memory_gb, webgl_renderer, touch_support,
                        first_seen, last_seen, visit_count
                    ) VALUES (
                        %s, %s, %s, %s, %s, %s, %s, %s, %s,
                        %s, %s, %s, %s, %s, %s, %s, %s, 1
                    )
                    """,
                    (
                        device_id,
                        device_data.get("ip_address"),
                        device_data.get("mac_address"),
                        device_data.get("canvas_fingerprint"),
                        device_data.get("fingerprint_hash"),
                        device_data.get("screen_resolution"),
                        device_data.get("color_depth"),
                        device_data.get("timezone"),
                        device_data.get("language"),
                        device_data.get("platform"),
                        device_data.get("user_agent"),
                        device_data.get("cpu_cores"),
                        device_data.get("memory_gb"),
                        device_data.get("webgl_renderer"),
                        bool(device_data.get("touch_support")),
                        now,
                        now,
                    ),
                )
            return {"is_new": True, "id": device_id}
        finally:
            conn.close()
    except Exception as e:
        print(f"log_device error: {e}")
        return {"is_new": False, "id": device_id}


def get_device_log(limit: int = 200) -> list[dict]:
    """Return the most recently discovered devices."""
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT *
                    FROM device_log
                    ORDER BY first_seen DESC
                    LIMIT %s
                    """,
                    (max(1, min(limit, 1000)),),
                )
                return cur.fetchall()
        finally:
            conn.close()
    except Exception as e:
        print(f"get_device_log error: {e}")
        return []

def create_cluster(name=None) -> str:
    conn = get_conn()
    c_id = str(uuid.uuid4())
    if not name:
        name = "Unknown"
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO clusters (id, name, is_confirmed, created_at) VALUES (%s, %s, %s, %s)",
            (c_id, name, False, datetime.now().strftime('%Y-%m-%d %H:%M:%S'))
        )
    conn.close()
    return c_id

def log_detection(session_id: str, cluster_id: str, score: float, metadata: str = None) -> str:
    conn = get_conn()
    d_id = str(uuid.uuid4())
    with conn.cursor() as cur:
        try:
            cur.execute(
                "INSERT INTO detections (id, session_id, cluster_id, timestamp, score, metadata) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (d_id, session_id, cluster_id, datetime.now().strftime('%Y-%m-%d %H:%M:%S'), score, metadata)
            )
        except Exception:
            cur.execute(
                "INSERT INTO detections (id, session_id, cluster_id, timestamp, score) VALUES (%s, %s, %s, %s, %s)",
                (d_id, session_id, cluster_id, datetime.now().strftime('%Y-%m-%d %H:%M:%S'), score)
            )
    conn.close()
    return d_id

def _deserialize_embedding(blob, sig_id: str = None):
    try:
        if not blob:
            print(f"Warning: Empty embedding blob skipped for {sig_id or 'unknown id'}")
            return None
        emb = np.frombuffer(bytes(blob), dtype=np.float32).copy()
        if emb.shape != (512,):
            print(
                f"Warning: Invalid embedding size skipped for {sig_id or 'unknown id'}: "
                f"{emb.shape}"
            )
            return None
        norm = np.linalg.norm(emb)
        if norm > 0:
            emb = emb / norm
        return emb.astype(np.float32)
    except Exception as e:
        print(f"Warning: Could not deserialize embedding {sig_id or 'unknown id'}: {e}")
        return None

def save_embedding(sig_id: str, cluster_id: str,
                   embedding: np.ndarray, quality: float = 0.5) -> bool:
    """INSERT a new embedding into MySQL. Never raises."""
    try:
        emb = np.asarray(embedding, dtype=np.float32)
        if emb.shape != (512,):
            print(f"save_embedding skipped invalid shape for {sig_id}: {emb.shape}")
            return False
        blob = emb.astype(np.float32).tobytes()
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    INSERT IGNORE INTO embeddings
                    (id, cluster_id, embedding, quality, created_at)
                    VALUES (%s, %s, %s, %s, %s)
                """, (
                    sig_id,
                    cluster_id,
                    blob,
                    float(quality),
                    datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                ))
            return True
        finally:
            conn.close()
    except Exception as e:
        print(f"save_embedding error for {sig_id}: {e}")
        return False

def load_all_embeddings() -> list[dict]:
    """SELECT all embeddings for FAISS rebuild on startup. Never raises."""
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT id, cluster_id, embedding, quality
                    FROM embeddings
                    ORDER BY created_at ASC
                """)
                rows = cur.fetchall()
        finally:
            conn.close()

        result = []
        for r in rows:
            emb = _deserialize_embedding(r.get('embedding'), r.get('id'))
            if emb is None:
                continue
            result.append({
                'id': r['id'],
                'cluster_id': r['cluster_id'],
                'embedding': emb,
                'quality': float(r.get('quality') or 0.5),
            })
        return result
    except Exception as e:
        print(f"load_all_embeddings error: {e}")
        return []

def load_embeddings_for_cluster(cluster_id: str) -> list[dict]:
    """SELECT all embeddings for a single cluster. Never raises."""
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT id, cluster_id, embedding, quality
                    FROM embeddings
                    WHERE cluster_id = %s
                    ORDER BY created_at ASC
                """, (cluster_id,))
                rows = cur.fetchall()
        finally:
            conn.close()

        result = []
        for r in rows:
            emb = _deserialize_embedding(r.get('embedding'), r.get('id'))
            if emb is None:
                continue
            result.append({
                'id': r['id'],
                'cluster_id': r['cluster_id'],
                'embedding': emb,
                'quality': float(r.get('quality') or 0.5),
            })
        return result
    except Exception as e:
        print(f"load_embeddings_for_cluster error for {cluster_id}: {e}")
        return []

def get_cluster_image_candidates(cluster_id: str, limit: int = 12) -> list[str]:
    """Return existing image filenames that can represent a cluster in the UI."""
    candidates = []
    seen = set()

    def add_candidate(value):
        if not value:
            return
        filename = normalize_face_filename(value)
        if filename in seen:
            return
        if resolve_face_image(filename):
            seen.add(filename)
            candidates.append(filename)

    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT id
                    FROM embeddings
                    WHERE cluster_id = %s
                    ORDER BY quality DESC, created_at DESC
                    LIMIT %s
                """, (cluster_id, limit))
                for row in cur.fetchall():
                    add_candidate(row.get("id"))

                cur.execute("""
                    SELECT df.frame_path
                    FROM detection_frames df
                    JOIN detections d ON d.id = df.detection_id
                    WHERE d.cluster_id = %s
                    ORDER BY df.confidence_score DESC, df.created_at DESC
                    LIMIT %s
                """, (cluster_id, limit))
                for row in cur.fetchall():
                    add_candidate(row.get("frame_path"))
        finally:
            conn.close()
    except Exception as e:
        print(f"get_cluster_image_candidates error for {cluster_id}: {e}")

    return candidates

def delete_embeddings_for_cluster(cluster_id: str):
    """DELETE all embeddings for a cluster. Never raises."""
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM embeddings WHERE cluster_id = %s", (cluster_id,))
        finally:
            conn.close()
    except Exception as e:
        print(f"delete_embeddings_for_cluster error for {cluster_id}: {e}")

def delete_embeddings(sig_ids: list[str]):
    """DELETE embeddings by signature id and report whether it succeeded."""
    if not sig_ids:
        return True
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                placeholders = ','.join(['%s'] * len(sig_ids))
                cur.execute(
                    f"DELETE FROM embeddings WHERE id IN ({placeholders})",
                    sig_ids
                )
        finally:
            conn.close()
        return True
    except Exception as e:
        print(f"delete_embeddings error: {e}")
        return False

def reassign_embeddings(sig_ids: list[str], new_cluster_id: str):
    """UPDATE cluster_id for a list of sig_ids. Never raises."""
    if not sig_ids:
        return True
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                placeholders = ','.join(['%s'] * len(sig_ids))
                cur.execute(
                    f"UPDATE embeddings SET cluster_id = %s WHERE id IN ({placeholders})",
                    [new_cluster_id, *sig_ids]
                )
        finally:
            conn.close()
        return True
    except Exception as e:
        print(f"reassign_embeddings error to {new_cluster_id}: {e}")
        return False

def get_embedding_count_by_cluster() -> dict[str, int]:
    """Returns { cluster_id: count } for all clusters. Never raises."""
    try:
        conn = get_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT cluster_id, COUNT(*) AS count
                    FROM embeddings
                    GROUP BY cluster_id
                """)
                rows = cur.fetchall()
        finally:
            conn.close()
        return {r['cluster_id']: int(r['count']) for r in rows}
    except Exception as e:
        print(f"get_embedding_count_by_cluster error: {e}")
        return {}

def start_session(device_id: str, session_id: str = None) -> str:
    conn = get_conn()
    s_id = session_id or str(uuid.uuid4())
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO sessions (id, device_id, start_time) VALUES (%s, %s, %s)",
            (s_id, device_id, datetime.now().strftime('%Y-%m-%d %H:%M:%S'))
        )
    conn.close()
    return s_id

def end_session(session_id: str):
    """Set end_time for a session."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE sessions SET end_time = %s WHERE id = %s",
                (datetime.now().strftime('%Y-%m-%d %H:%M:%S'), session_id)
            )
    except Exception as e:
        print(f"Error ending session: {e}")
    finally:
        conn.close()

def get_all_sessions(limit: int = 50):
    """Fetch all sessions with accurate end times and live status.

    The key problem this fixes: sessions where end_time IS NULL were previously
    returned raw, causing the frontend to treat them as "still running" and
    compute duration as NOW() - start_time — producing "19h 23m LIVE" for a
    session from yesterday that the browser tab closed without clicking Stop.

    We now compute an *effective* end time:
      - If end_time is set: use it (normal case)
      - If end_time is NULL but session_details.updated_at is recent (< 3 min):
        the session IS actually live — leave end_time as None in the response
      - If end_time is NULL and updated_at is stale (or NULL): the session
        crashed/dropped. Use updated_at (or start_time) as the effective end
        so the frontend can show a real duration instead of "19h"

    We also return is_live so the frontend doesn't have to guess from end_time.
    """
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT
                    s.id, s.device_id, s.start_time, s.end_time,
                    sd.user_id, sd.status, sd.is_live, sd.updated_at,
                    COALESCE(u.display_name, sd.user_id) AS display_name,
                    (SELECT COUNT(*) FROM detections d WHERE d.session_id = s.id) AS detection_count
                FROM sessions s
                LEFT JOIN session_details sd ON sd.session_id = s.id
                LEFT JOIN users u ON u.username = sd.user_id
                ORDER BY s.start_time DESC
                LIMIT %s
            """, (limit,))
            rows = cur.fetchall()

        result = []
        now = datetime.now()
        stale_cutoff = 3 * 60  # seconds — anything older than 3 min is not live

        for r in rows:
            start     = r['start_time']
            end       = r['end_time']
            updated   = r['updated_at']
            db_is_live = bool(r.get('is_live', 0))
            status    = r.get('status', 'inactive')

            # A session is genuinely live only when:
            #   - status is 'active' AND is_live is True AND
            #   - updated_at is within the last 3 minutes
            actually_live = (
                status == 'active'
                and db_is_live
                and updated is not None
                and (now - updated).total_seconds() < stale_cutoff
            )

            # Compute effective_end for duration calculation.
            # If the session IS live, effective_end stays None (open interval).
            # If not live but end_time is NULL (crash / tab close), use
            # updated_at as the best estimate of when it stopped.
            if actually_live:
                effective_end = None
            elif end is not None:
                effective_end = end
            elif updated is not None:
                effective_end = updated  # best estimate for crashed session
            else:
                effective_end = start    # degenerate case: zero-duration

            duration_seconds = None
            if effective_end is not None and start is not None:
                duration_seconds = max(0, (effective_end - start).total_seconds())

            result.append({
                'id':               r['id'],
                'device_id':        r['device_id'],
                'user_id':          r.get('user_id'),
                'display_name':      r.get('display_name') or r.get('user_id'),
                'start_time':       start.strftime('%Y-%m-%dT%H:%M:%S') if start else None,
                'end_time':         effective_end.strftime('%Y-%m-%dT%H:%M:%S') if effective_end else None,
                'is_live':          actually_live,
                'detection_count':  r['detection_count'],
                'duration_seconds': duration_seconds,
            })

        return result
    except Exception as e:
        print(f"get_all_sessions error: {e}")
        return []
    finally:
        conn.close()

def get_detections_for_session(session_id: str, limit: int = 500) -> list:
    """Fetch all detections for a specific session."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    d.id, d.timestamp, d.score, d.session_id,
                    c.id AS cluster_id,
                    c.name AS cluster_name,
                    c.is_confirmed
                FROM detections d
                JOIN clusters c ON d.cluster_id = c.id
                WHERE d.session_id = %s
                ORDER BY d.timestamp ASC
                LIMIT %s
            """, (session_id, limit))
            rows = cur.fetchall()
        conn.close()
        result = []
        for r in rows:
            ts = r['timestamp']
            result.append({
                'id': r['id'],
                'timestamp': ts.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(ts, 'strftime') else str(ts),
                'score': float(r['score']),
                'session_id': r['session_id'],
                'cluster_id': r['cluster_id'],
                'cluster_name': r['cluster_name'],
                'is_confirmed': bool(r['is_confirmed']),
            })
        return result
    except Exception:
        conn.close()
        return []

def log_detection_frame(detection_id: str, frame_path: str, confidence_score: float, face_bbox: str = None):
    """Store detection frame metadata in database"""
    conn = get_conn()
    frame_id = str(uuid.uuid4())
    try:
        with conn.cursor() as cur:
            cur.execute("""
                INSERT INTO detection_frames 
                (id, detection_id, frame_path, confidence_score, face_bbox, created_at)
                VALUES (%s, %s, %s, %s, %s, %s)
            """, (frame_id, detection_id, frame_path, confidence_score, face_bbox, 
                  datetime.now().strftime('%Y-%m-%d %H:%M:%S')))
        conn.close()
        return frame_id
    except Exception as e:
        print(f"Error logging detection frame: {e}")
        conn.close()
        return None

def create_session_detail(session_id: str, user_id: str = None, is_admin: bool = False, source: str = None):
    """Create session detail record for live monitoring tracking"""
    conn = get_conn()
    detail_id = str(uuid.uuid4())
    try:
        with conn.cursor() as cur:
            cur.execute("""
                INSERT INTO session_details 
                (id, session_id, user_id, is_admin, status, is_live, source, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """, (detail_id, session_id, user_id, is_admin, 'active', 1, source or 'user',
                  datetime.now().strftime('%Y-%m-%d %H:%M:%S')))
        conn.close()
        return detail_id
    except Exception as e:
        print(f"Error creating session detail: {e}")
        conn.close()
        return None

def update_session_frame(session_id: str, frame_path: str, detection_time: str = None):
    """Update the latest frame for a session"""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE session_details 
                SET last_frame_path = %s, last_detection_time = %s, updated_at = %s
                WHERE session_id = %s
            """, (frame_path, detection_time or datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                  datetime.now().strftime('%Y-%m-%d %H:%M:%S'), session_id))
        conn.close()
    except Exception as e:
        print(f"Error updating session frame: {e}")
        conn.close()

def update_session_live_details(session_id: str, frame_data_url: str = None, detection: str = None, source: str = None, is_live: bool = True):
    """Update the live monitoring status and preview URL for a session"""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            if is_live:
                cur.execute("""
                    UPDATE session_details 
                    SET frame_data_url = %s, detection = %s, source = %s, is_live = %s, updated_at = %s
                    WHERE session_id = %s
                """, (frame_data_url, detection, source or 'user', 1,
                      datetime.now().strftime('%Y-%m-%d %H:%M:%S'), session_id))
            else:
                cur.execute("""
                    UPDATE session_details 
                    SET is_live = 0, updated_at = %s
                    WHERE session_id = %s
                """, (datetime.now().strftime('%Y-%m-%d %H:%M:%S'), session_id))
        conn.close()
    except Exception as e:
        print(f"Error updating session live details: {e}")
        conn.close()

def get_active_sessions():
    """Get all active monitoring sessions"""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT sd.*, s.device_id, s.start_time,
                       COALESCE(u.display_name, sd.user_id) AS display_name
                FROM session_details sd
                JOIN sessions s ON sd.session_id = s.id
                LEFT JOIN users u ON u.username = sd.user_id
                WHERE sd.status = 'active'
                  AND sd.is_live = 1
                  AND sd.updated_at > NOW() - INTERVAL 3 MINUTE
                ORDER BY sd.updated_at DESC
                LIMIT 100
            """)
            rows = cur.fetchall()
        conn.close()
        return rows
    except Exception:
        conn.close()
        return []

def get_detection_frames(limit: int = 50):
    """Get recent detection frames with metadata"""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT df.*, d.score, c.name as cluster_name
                FROM detection_frames df
                JOIN detections d ON df.detection_id = d.id
                JOIN clusters c ON d.cluster_id = c.id
                ORDER BY df.created_at DESC
                LIMIT %s
            """, (limit,))
            rows = cur.fetchall()
        conn.close()
        return rows
    except Exception:
        conn.close()
        return []

# ── merge_votes helpers ───────────────────────────────────────────────────────

def upsert_merge_vote(source_cluster_id: str, target_cluster_id: str, score: float) -> dict:
    """Increment hit count for a strong-grey-zone candidate pair.

    Creates the row on first hit, increments hit_count on subsequent hits,
    and always keeps best_score as the highest score seen for this pair.
    Returns the updated row dict so the caller can check hit_count.
    """
    conn = get_conn()
    now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    try:
        with conn.cursor() as cur:
            # Check if a vote row already exists for this pair
            cur.execute("""
                SELECT * FROM merge_votes
                WHERE source_cluster_id = %s AND target_cluster_id = %s
            """, (source_cluster_id, target_cluster_id))
            row = cur.fetchone()
            if row:
                new_count = row['hit_count'] + 1
                new_best  = max(row['best_score'], score)
                cur.execute("""
                    UPDATE merge_votes
                    SET hit_count = %s, best_score = %s, last_seen = %s
                    WHERE id = %s
                """, (new_count, new_best, now, row['id']))
                row['hit_count']  = new_count
                row['best_score'] = new_best
                row['last_seen']  = now
                return row
            else:
                vote_id = str(uuid.uuid4())
                cur.execute("""
                    INSERT INTO merge_votes
                    (id, source_cluster_id, target_cluster_id, hit_count, best_score, first_seen, last_seen)
                    VALUES (%s, %s, %s, 1, %s, %s, %s)
                """, (vote_id, source_cluster_id, target_cluster_id, score, now, now))
                return {
                    'id': vote_id,
                    'source_cluster_id': source_cluster_id,
                    'target_cluster_id': target_cluster_id,
                    'hit_count': 1,
                    'best_score': score,
                    'first_seen': now,
                    'last_seen': now,
                }
    finally:
        conn.close()

def delete_merge_vote(source_cluster_id: str, target_cluster_id: str):
    """Remove a vote row after the merge has been executed or expired."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                DELETE FROM merge_votes
                WHERE source_cluster_id = %s AND target_cluster_id = %s
            """, (source_cluster_id, target_cluster_id))
    finally:
        conn.close()

def expire_stale_votes(ttl_minutes: int = 10):
    """Delete vote rows where last_seen is older than ttl_minutes."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                DELETE FROM merge_votes
                WHERE last_seen < NOW() - INTERVAL %s MINUTE
            """, (ttl_minutes,))
    finally:
        conn.close()

# ── duplicate_flags helpers ───────────────────────────────────────────────────

def upsert_duplicate_flag(cluster_id_a: str, cluster_id_b: str, score: float):
    """Insert or update a weak-grey-zone duplicate flag."""
    # Canonical ordering so (a,b) and (b,a) are the same row
    id_a, id_b = sorted([cluster_id_a, cluster_id_b])
    conn = get_conn()
    now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT id, status, best_score FROM duplicate_flags
                WHERE cluster_id_a = %s AND cluster_id_b = %s
            """, (id_a, id_b))
            row = cur.fetchone()
            if row:
                # Never re-open a dismissed flag; just update best_score if higher
                if row['status'] == 'dismissed':
                    return
                if score > row['best_score']:
                    cur.execute("""
                        UPDATE duplicate_flags SET best_score = %s WHERE id = %s
                    """, (score, row['id']))
            else:
                cur.execute("""
                    INSERT INTO duplicate_flags
                    (id, cluster_id_a, cluster_id_b, best_score, flagged_at, status)
                    VALUES (%s, %s, %s, %s, %s, 'pending')
                """, (str(uuid.uuid4()), id_a, id_b, score, now))
    finally:
        conn.close()

def get_pending_duplicate_flags() -> list:
    """Returns all pending duplicate flags with cluster name info for the UI."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT
                    df.id, df.best_score, df.flagged_at, df.status,
                    df.cluster_id_a, ca.name AS name_a, ca.is_confirmed AS confirmed_a,
                    (
                        SELECT e.id
                        FROM embeddings e
                        WHERE e.cluster_id = df.cluster_id_a
                        ORDER BY e.created_at ASC
                        LIMIT 1
                    ) AS sig_a,
                    df.cluster_id_b, cb.name AS name_b, cb.is_confirmed AS confirmed_b,
                    (
                        SELECT e.id
                        FROM embeddings e
                        WHERE e.cluster_id = df.cluster_id_b
                        ORDER BY e.created_at ASC
                        LIMIT 1
                    ) AS sig_b
                FROM duplicate_flags df
                JOIN clusters ca ON df.cluster_id_a = ca.id
                JOIN clusters cb ON df.cluster_id_b = cb.id
                WHERE df.status = 'pending'
                ORDER BY df.best_score DESC, df.flagged_at DESC
            """)
            rows = cur.fetchall()
        result = []
        for r in rows:
            flagged_at = r['flagged_at']
            result.append({
                **r,
                'flagged_at': flagged_at.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(flagged_at, 'strftime') else str(flagged_at),
                'confirmed_a': bool(r['confirmed_a']),
                'confirmed_b': bool(r['confirmed_b']),
                'best_score':  float(r['best_score']),
            })
        return result
    except Exception as e:
        print(f"get_pending_duplicate_flags error: {e}")
        return []
    finally:
        conn.close()

def dismiss_duplicate_flag(flag_id: str):
    """Mark a weak-grey flag as dismissed — admin decided they are different people."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE duplicate_flags SET status = 'dismissed' WHERE id = %s
            """, (flag_id,))
    finally:
        conn.close()

def mark_session_inactive(session_id: str):
    """Close a live session when a websocket/browser connection ends."""
    conn = get_conn()
    now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE sessions SET end_time = COALESCE(end_time, %s) WHERE id = %s",
                (now, session_id)
            )
            cur.execute("""
                UPDATE session_details
                SET status = 'inactive', is_live = 0, updated_at = %s
                WHERE session_id = %s
            """, (now, session_id))
    finally:
        conn.close()

def heartbeat_session(session_id: str):
    """Refresh live session metadata while frames are still arriving."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE session_details
                SET status = 'active', is_live = 1, updated_at = %s
                WHERE session_id = %s
            """, (datetime.now().strftime('%Y-%m-%d %H:%M:%S'), session_id))
    finally:
        conn.close()

def cleanup_stale_sessions(stale_minutes: int = 3):
    """Mark live sessions inactive if they stopped heartbeating."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE sessions s
                JOIN session_details sd ON sd.session_id = s.id
                SET
                    s.end_time = COALESCE(s.end_time, sd.updated_at, s.start_time),
                    sd.status = 'inactive',
                    sd.is_live = 0,
                    sd.updated_at = NOW()
                WHERE sd.status = 'active'
                  AND sd.is_live = 1
                  AND (
                    sd.updated_at IS NULL
                    OR sd.updated_at < NOW() - INTERVAL %s MINUTE
                  )
            """, (stale_minutes,))
    finally:
        conn.close()

def delete_duplicate_flags_for_cluster(cluster_id: str):
    """Remove all flags involving a cluster (called after merge or delete)."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                DELETE FROM duplicate_flags
                WHERE cluster_id_a = %s OR cluster_id_b = %s
            """, (cluster_id, cluster_id))
    finally:
        conn.close()


# =============================================================================
# Algorithm V2 Helper Functions
# =============================================================================

def get_cluster_by_id(cluster_id: str):
    """Get a single cluster by ID."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM clusters WHERE id = %s", (cluster_id,))
            return cur.fetchone()
    finally:
        conn.close()

def get_all_clusters():
    """Get all clusters with their detection counts."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    c.id, c.name, c.is_confirmed, c.created_at,
                    COUNT(d.id) as detection_count
                FROM clusters c
                LEFT JOIN detections d ON c.id = d.cluster_id
                GROUP BY c.id
                ORDER BY c.created_at DESC
            """)
            rows = cur.fetchall()
            result = []
            for r in rows:
                created_at = r.get('created_at')
                result.append({
                    'id': r['id'],
                    'name': r['name'],
                    'is_confirmed': bool(r['is_confirmed']),
                    'created_at': created_at.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(created_at, 'strftime') else str(created_at),
                    'detection_count': r['detection_count'] or 0,
                })
            return result
    finally:
        conn.close()

def update_cluster_name(cluster_id: str, name: str, is_confirmed: bool = True):
    """Update a cluster's name and confirmation status."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE clusters SET name = %s, is_confirmed = %s WHERE id = %s",
                (name, is_confirmed, cluster_id)
            )
    finally:
        conn.close()

def merge_clusters(source_ids: list, target_id: str):
    """Merge multiple source clusters into a target cluster.
    
    Args:
        source_ids: List of cluster IDs to merge into target
        target_id: The cluster ID to merge into
    """
    if not source_ids:
        return
    
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            # Update all detections from source clusters to target
            for source_id in source_ids:
                cur.execute(
                    "UPDATE detections SET cluster_id = %s WHERE cluster_id = %s",
                    (target_id, source_id)
                )
            # Delete source clusters
            placeholders = ','.join(['%s'] * len(source_ids))
            cur.execute(
                f"DELETE FROM clusters WHERE id IN ({placeholders})",
                source_ids
            )
    finally:
        conn.close()

def delete_cluster(cluster_id: str):
    """Delete a cluster and all its associated data."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            # Delete detections first
            cur.execute("DELETE FROM detections WHERE cluster_id = %s", (cluster_id,))
            # Delete the cluster
            cur.execute("DELETE FROM clusters WHERE id = %s", (cluster_id,))
    finally:
        conn.close()

def get_history(limit: int = 100):
    """Get recent detection history with cluster names."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    d.id,
                    d.session_id,
                    d.cluster_id,
                    d.timestamp,
                    d.score,
                    c.name as cluster_name,
                    c.is_confirmed
                FROM detections d
                LEFT JOIN clusters c ON d.cluster_id = c.id
                ORDER BY d.timestamp DESC
                LIMIT %s
            """, (limit,))
            rows = cur.fetchall()
            result = []
            for r in rows:
                ts = r['timestamp']
                result.append({
                    'id': r['id'],
                    'session_id': r['session_id'],
                    'cluster_id': r['cluster_id'],
                    'timestamp': ts.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(ts, 'strftime') else str(ts),
                    'score': float(r['score']),
                    'cluster_name': r['cluster_name'] or 'Unknown',
                    'is_confirmed': bool(r['is_confirmed']),
                })
            return result
    finally:
        conn.close()
