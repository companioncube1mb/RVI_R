"""ミニアプリ用のローカルサーバー。

    python serve.py

で起動し、http://localhost:8000/ から各アプリを開く。

- このPCからしか開けない（127.0.0.1 だけで待ち受ける）
- ブラウザにファイルを覚えさせない（git pull で更新したあと、古いプログラムが使われないように）
"""

import http.server
import sys

HOST = "127.0.0.1"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer((HOST, PORT), NoCacheHandler)
    print(f"起動しました: http://localhost:{PORT}/")
    print(f"  同人アシスタント: http://localhost:{PORT}/assistant/")
    print(f"  画像仕分け:       http://localhost:{PORT}/image-sorter/")
    print("止めるときは Ctrl + C")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
