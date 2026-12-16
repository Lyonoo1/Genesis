import os
import subprocess
import time
import urllib.request
import signal
import socket

def get_free_port():
    s = socket.socket()
    s.bind(('', 0))
    port = s.getsockname()[1]
    s.close()
    return port

free_port = get_free_port()
bin_path = os.path.abspath("bin/genesis-engine")
print(f"Testing binary: {bin_path} on port {free_port}")

env = dict(os.environ)
env["PORT"] = str(free_port)
test_dir = f"/tmp/genesis_engine_verify_{os.getpid()}"
env["GENESIS_DATA_DIR"] = test_dir
os.makedirs(test_dir, exist_ok=True)

proc = subprocess.Popen(
    [bin_path],
    env=env,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)

success = False
try:
    for i in range(60):
        if proc.poll() is not None:
            stdout, stderr = proc.communicate()
            print(f"Process exited prematurely with code {proc.returncode}!")
            print(f"STDOUT:\n{stdout}")
            print(f"STDERR:\n{stderr}")
            break
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{free_port}/api/health", timeout=1) as resp:
                print(f"Health Status: {resp.status}")
                body = resp.read().decode('utf-8')
                print(f"Health Response: {body}")
                if resp.status == 200 and "genesis-core-api" in body:
                    success = True
                    break
        except Exception as e:
            if i % 4 == 0:
                print(f"Waiting for engine... attempt {i}: {e}", flush=True)
            time.sleep(0.5)

    if success:
        # Also test static SPA root serving
        with urllib.request.urlopen(f"http://127.0.0.1:{free_port}/", timeout=1) as root_resp:
            print(f"Root Page Status: {root_resp.status}")
            root_content = root_resp.read().decode('utf-8')
            assert "<html" in root_content.lower() or "<!doctype" in root_content.lower()
            print("Root page served Next.js static HTML successfully!")

        # Also test dynamic SPA chat routing
        with urllib.request.urlopen(f"http://127.0.0.1:{free_port}/chat/test-session-123", timeout=1) as chat_resp:
            print(f"Chat Page Status: {chat_resp.status}")
            chat_content = chat_resp.read().decode('utf-8')
            assert "<html" in chat_content.lower() or "<!doctype" in chat_content.lower()
            print("Chat page served Next.js static HTML successfully!")

        db_path = os.path.join(test_dir, "genesis.db")
        print(f"Checking SQLite DB in {db_path} -> Exists: {os.path.exists(db_path)}")
        assert os.path.exists(db_path)
        print("ALL VERIFICATIONS PASSED 100%!")
finally:
    if not success:
        try:
            os.kill(proc.pid, signal.SIGTERM)
            out, err = proc.communicate(timeout=2)
            print(f"FAILED TO CONNECT.\nSTDOUT:\n{out}\nSTDERR:\n{err}", flush=True)
        except Exception:
            try:
                os.kill(proc.pid, signal.SIGKILL)
            except Exception:
                pass
    else:
        try:
            os.kill(proc.pid, signal.SIGKILL)
        except Exception:
            pass
    import shutil
    shutil.rmtree(test_dir, ignore_errors=True)

if not success:
    exit(1)
