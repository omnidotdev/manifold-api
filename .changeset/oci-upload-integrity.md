---
"@omnidotdev/manifold-api": patch
---

Security: completing a blob upload no longer writes over, or on a digest mismatch deletes, a blob the registry already stores. Blobs are stored once per digest for all repositories, and the upload wrote the client's declared digest before checking it, so anyone able to push to any repository could replace another repository's layer with other bytes, or have it deleted, by declaring its digest. An upload of an already stored digest is now only verified against it, and a mismatch is refused without touching it.
