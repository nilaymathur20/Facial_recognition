import pymysql
import uuid
from datetime import datetime
from face_monitor.config import CONFIG
from dotenv import load_dotenv
from pathlib import Path
import os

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
        autocommit=True
    )


def init_db():
    try:
        # First connect without DB to create it if it doesn't exist
        temp_conn = pymysql.connect(
            host=CONFIG.MYSQL_HOST,
            user=CONFIG.MYSQL_USER,
            password=CONFIG.MYSQL_PASSWORD,
            autocommit=True
        )
        with temp_conn.cursor() as cur:
            cur.execute(f"CREATE DATABASE IF NOT EXISTS {CONFIG.MYSQL_DB}")
        temp_conn.close()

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
            role VARCHAR(20) NOT NULL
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

        conn.commit()
    except Exception as e:
        print(f"Warning: Could not connect to MySQL. Ensure it is running. Error: {e}")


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


def log_detection(session_id: str, cluster_id: str, score: float) -> str:
    conn = get_conn()
    d_id = str(uuid.uuid4())
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO detections (id, session_id, cluster_id, timestamp, score) VALUES (%s, %s, %s, %s, %s)",
            (d_id, session_id, cluster_id, datetime.now().strftime('%Y-%m-%d %H:%M:%S'), score)
        )
    conn.close()
    return d_id


def start_session(device_id: str) -> str:
    conn = get_conn()
    s_id = str(uuid.uuid4())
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
    """Fetch all sessions ordered by start_time descending, with detection count."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    s.id, s.device_id, s.start_time, s.end_time,
                    (SELECT COUNT(*) FROM detections d WHERE d.session_id = s.id) AS detection_count
                FROM sessions s
                ORDER BY s.start_time DESC
                LIMIT %s
            """, (limit,))
            rows = cur.fetchall()
        conn.close()
        return rows
    except Exception:
        conn.close()
        return []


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
                SELECT sd.*, s.device_id, s.start_time
                FROM session_details sd
                JOIN sessions s ON sd.session_id = s.id
                WHERE sd.status = 'active'
                ORDER BY sd.updated_at DESC
                LIMIT 10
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