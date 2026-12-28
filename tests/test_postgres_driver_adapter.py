"""Regression tests for the pg8000 DB-API compatibility layer."""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

os.environ.setdefault("SESSION_SECRET", "defenx-vision-backend-test-session")
os.environ.setdefault("ADMIN_USERNAME", "ROVERADMIN")
os.environ.setdefault("ADMIN_PASSWORD", "test-only-admin-password")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

import app as rover_app  # noqa: E402


class FakeCursor:
    description = [("value", None), ("count", None)]

    def __init__(self):
        self.closed = False
        self.executed = []

    def execute(self, *args, **kwargs):
        self.executed.append((args, kwargs))
        return self

    def executemany(self, *args, **kwargs):
        self.executed.append((args, kwargs))
        return self

    def fetchone(self):
        return ("ok", 7)

    def fetchall(self):
        return [("ok", 7), ("ready", 8)]

    def fetchmany(self, size=1):
        return [("ok", 7)][:size]

    def close(self):
        self.closed = True


class FakeConnection:
    def __init__(self):
        self.autocommit = False
        self.cursor_instance = FakeCursor()
        self.committed = 0
        self.rolled_back = 0
        self.closed = False

    def cursor(self):
        return self.cursor_instance

    def commit(self):
        self.committed += 1

    def rollback(self):
        self.rolled_back += 1

    def close(self):
        self.closed = True


class FakeDriver:
    def __init__(self):
        self.connection = FakeConnection()
        self.kwargs = None

    def connect(self, **kwargs):
        self.kwargs = kwargs
        return self.connection


class Pg8000AdapterTests(unittest.TestCase):
    def test_hyperdrive_parameters_and_dict_rows(self):
        driver = FakeDriver()
        adapter = rover_app._Pg8000Compat(driver)

        with adapter.connect(
            host="hyperdrive.internal",
            port=5432,
            user="rover",
            password="secret",
            dbname="defenx",
            sslmode="disable",
            autocommit=True,
            connect_timeout=3,
        ) as connection:
            self.assertIsNone(driver.kwargs["ssl_context"])
            self.assertEqual(driver.kwargs["database"], "defenx")
            self.assertEqual(driver.kwargs["timeout"], 3.0)
            self.assertTrue(connection.autocommit)

            with connection.cursor(row_factory=adapter.rows.dict_row) as cursor:
                self.assertIs(cursor.execute("SELECT %s", (1,)), cursor)
                self.assertEqual(cursor.fetchone(), {"value": "ok", "count": 7})
                self.assertEqual(cursor.fetchall(), [
                    {"value": "ok", "count": 7},
                    {"value": "ready", "count": 8},
                ])

        self.assertEqual(driver.connection.committed, 1)
        self.assertTrue(driver.connection.closed)
        self.assertTrue(driver.connection.cursor_instance.closed)

    def test_database_url_decodes_credentials_and_honors_sslmode(self):
        driver = FakeDriver()
        adapter = rover_app._Pg8000Compat(driver)

        with adapter.connect(
            "postgresql://rover%2Fadmin:p%40ss%3Aword@db.example.test:5433/defenx"
            "?sslmode=require&connect_timeout=4"
        ):
            pass

        self.assertEqual(driver.kwargs["user"], "rover/admin")
        self.assertEqual(driver.kwargs["password"], "p@ss:word")
        self.assertEqual(driver.kwargs["database"], "defenx")
        self.assertEqual(driver.kwargs["port"], 5433)
        self.assertEqual(driver.kwargs["timeout"], 4.0)
        self.assertIsNotNone(driver.kwargs["ssl_context"])

    def test_exception_rolls_back_and_closes_connection(self):
        driver = FakeDriver()
        adapter = rover_app._Pg8000Compat(driver)

        with self.assertRaisesRegex(RuntimeError, "test failure"):
            with adapter.connect(host="localhost", user="rover", sslmode="disable"):
                raise RuntimeError("test failure")

        self.assertEqual(driver.connection.rolled_back, 1)
        self.assertEqual(driver.connection.committed, 0)
        self.assertTrue(driver.connection.closed)

    def test_real_pg8000_uses_single_sync_pipeline_and_simple_commit(self):
        import socket
        import struct
        import threading
        import pg8000.dbapi as pg8000

        def pg_msg(code: bytes, payload: bytes = b"") -> bytes:
            return code + struct.pack("!I", len(payload) + 4) + payload

        client_sock, server_sock = socket.socketpair()
        recorded_frames: list[bytes] = []
        server_errors: list[Exception] = []

        def fake_pg_server():
            try:
                # 1. Read startup/SSLRequest messages: int32 length + body
                while True:
                    raw_len = server_sock.recv(4)
                    startup_len = struct.unpack("!I", raw_len)[0]
                    body = b""
                    remaining = startup_len - 4
                    while remaining > 0:
                        chunk = server_sock.recv(remaining)
                        body += chunk
                        remaining -= len(chunk)
                    if startup_len == 8 and body == struct.pack("!I", 80877103):
                        server_sock.sendall(b"N")
                        continue
                    break
                # Send AuthenticationOk + ReadyForQuery('I')
                server_sock.sendall(pg_msg(b"R", struct.pack("!I", 0)) + pg_msg(b"Z", b"I"))

                tx_status = b"I"
                buf = b""
                while True:
                    chunk = server_sock.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                    while len(buf) >= 5:
                        mtype = buf[:1]
                        mlen = struct.unpack("!I", buf[1:5])[0]
                        if len(buf) < 1 + mlen:
                            break
                        body = buf[5 : 1 + mlen]
                        buf = buf[1 + mlen :]
                        recorded_frames.append(mtype)
                        if mtype == b"X":
                            return
                        if mtype == b"Q":
                            sql = body.rstrip(b"\x00").decode("utf-8").lower()
                            if sql == "begin transaction":
                                tx_status = b"T"
                                server_sock.sendall(pg_msg(b"C", b"BEGIN\x00") + pg_msg(b"Z", tx_status))
                            elif sql == "commit":
                                tx_status = b"I"
                                server_sock.sendall(pg_msg(b"C", b"COMMIT\x00") + pg_msg(b"Z", tx_status))
                            elif sql == "select 1":
                                col = b"val\x00" + struct.pack("!ihihih", 0, 0, 23, 4, -1, 0)
                                row = struct.pack("!H", 1) + struct.pack("!I", 1) + b"1"
                                server_sock.sendall(
                                    pg_msg(b"T", struct.pack("!H", 1) + col)
                                    + pg_msg(b"D", row)
                                    + pg_msg(b"C", b"SELECT 1\x00")
                                    + pg_msg(b"Z", tx_status)
                                )
                            else:
                                server_sock.sendall(pg_msg(b"C", b"OK\x00") + pg_msg(b"Z", tx_status))
                        elif mtype == b"P":
                            server_sock.sendall(pg_msg(b"1"))
                        elif mtype == b"D":
                            col = b"username\x00" + struct.pack("!ihihih", 0, 0, 25, -1, -1, 0)
                            server_sock.sendall(
                                pg_msg(b"t", struct.pack("!HI", 1, 25))
                                + pg_msg(b"T", struct.pack("!H", 1) + col)
                            )
                        elif mtype == b"B":
                            server_sock.sendall(pg_msg(b"2"))
                        elif mtype == b"E":
                            val = b"MAHANTESH"
                            row = struct.pack("!H", 1) + struct.pack("!I", len(val)) + val
                            server_sock.sendall(pg_msg(b"D", row) + pg_msg(b"C", b"SELECT 1\x00"))
                        elif mtype == b"S":
                            server_sock.sendall(pg_msg(b"Z", tx_status))
                        elif mtype == b"H":
                            server_errors.append(AssertionError("Unexpected intermediate FLUSH frame in pipeline"))
            except Exception as exc:
                server_errors.append(exc)
            finally:
                server_sock.close()

        thread = threading.Thread(target=fake_pg_server, daemon=True)
        thread.start()
        try:
            adapter = rover_app._Pg8000Compat(pg8000)
            with adapter.connect(
                host=None, sock=client_sock, user="rover", database="defenx",
                sslmode="disable", autocommit=True,
            ) as conn:
                conn.autocommit = False
                with conn.cursor(row_factory=adapter.rows.dict_row) as cur:
                    cur.execute("SELECT 1")
                    self.assertEqual(cur.fetchone(), {"val": 1})
                    cur.execute("SELECT username FROM users WHERE username=%s", ("MAHANTESH",))
                    self.assertEqual(cur.fetchone(), {"username": "MAHANTESH"})
        finally:
            thread.join(timeout=5)

        self.assertEqual(server_errors, [])
        # Expect: begin(Q), SELECT 1(Q), parameterized query(P, D, B, E, S), commit(Q), terminate(X)
        self.assertEqual(
            recorded_frames,
            [b"Q", b"Q", b"P", b"D", b"B", b"E", b"S", b"Q", b"X"],
        )

    def test_real_pg8000_pipeline_handles_mixed_params_and_rollback_on_error(self):
        import socket
        import struct
        import threading
        import pg8000.dbapi as pg8000

        def pg_msg(code: bytes, payload: bytes = b"") -> bytes:
            return code + struct.pack("!I", len(payload) + 4) + payload

        client_sock, server_sock = socket.socketpair()
        bind_payloads: list[bytes] = []
        recorded_frames: list[bytes] = []

        def fake_pg_server():
            try:
                while True:
                    raw_len = server_sock.recv(4)
                    startup_len = struct.unpack("!I", raw_len)[0]
                    body = b""
                    remaining = startup_len - 4
                    while remaining > 0:
                        chunk = server_sock.recv(remaining)
                        body += chunk
                        remaining -= len(chunk)
                    if startup_len == 8 and body == struct.pack("!I", 80877103):
                        server_sock.sendall(b"N")
                        continue
                    break
                server_sock.sendall(pg_msg(b"R", struct.pack("!I", 0)) + pg_msg(b"Z", b"I"))

                tx_status = b"I"
                buf = b""
                call_num = 0
                while True:
                    chunk = server_sock.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                    while len(buf) >= 5:
                        mtype = buf[:1]
                        mlen = struct.unpack("!I", buf[1:5])[0]
                        if len(buf) < 1 + mlen:
                            break
                        body = buf[5 : 1 + mlen]
                        buf = buf[1 + mlen :]
                        recorded_frames.append(mtype)
                        if mtype == b"X":
                            return
                        if mtype == b"Q":
                            sql = body.rstrip(b"\x00").decode("utf-8").lower()
                            if sql == "begin transaction":
                                tx_status = b"T"
                                server_sock.sendall(pg_msg(b"C", b"BEGIN\x00") + pg_msg(b"Z", tx_status))
                            elif sql == "rollback":
                                tx_status = b"I"
                                server_sock.sendall(pg_msg(b"C", b"ROLLBACK\x00") + pg_msg(b"Z", tx_status))
                        elif mtype == b"P":
                            call_num += 1
                            if call_num == 1:
                                server_sock.sendall(pg_msg(b"1"))
                        elif mtype == b"D":
                            if call_num == 1:
                                server_sock.sendall(pg_msg(b"t", struct.pack("!H", 0)) + pg_msg(b"n"))
                        elif mtype == b"B":
                            bind_payloads.append(body)
                            if call_num == 1:
                                server_sock.sendall(pg_msg(b"2"))
                        elif mtype == b"E":
                            if call_num == 1:
                                server_sock.sendall(pg_msg(b"C", b"INSERT 0 1\x00"))
                        elif mtype == b"S":
                            if call_num == 2:
                                err = b"SERROR\x00C42501\x00Mpermission denied\x00\x00"
                                tx_status = b"E"
                                server_sock.sendall(pg_msg(b"E", err) + pg_msg(b"Z", tx_status))
                            else:
                                server_sock.sendall(pg_msg(b"Z", tx_status))
            finally:
                server_sock.close()

        thread = threading.Thread(target=fake_pg_server, daemon=True)
        thread.start()
        try:
            adapter = rover_app._Pg8000Compat(pg8000)
            with self.assertRaises(pg8000.DatabaseError) as ctx:
                with adapter.connect(
                    host=None, sock=client_sock, user="rover", database="defenx",
                    sslmode="disable", autocommit=True,
                ) as conn:
                    conn.autocommit = False
                    with conn.cursor() as cur:
                        cur.execute("INSERT INTO t VALUES (%s,%s,%s,%s)", ("disabled$%", None, True, 42))
                        cur.execute("DELETE FROM t WHERE id=%s", ("abc",))
        finally:
            thread.join(timeout=5)

        self.assertIn("42501", str(ctx.exception))
        self.assertIn(b"disabled$%", bind_payloads[0])
        self.assertEqual(recorded_frames, [b"Q", b"P", b"D", b"B", b"E", b"S", b"P", b"D", b"B", b"E", b"S", b"Q", b"X"])


if __name__ == "__main__":
    unittest.main()
