"""
database.py
===========
Única camada de acesso a dados do sistema (SQLite nativo, sem ORM).

Responsabilidades:
  - Gerenciar a conexão com o banco já existente (sem criar arquivo fantasma)
  - Sessões e mensagens (histórico de conversa)
  - Auditoria de consumo de tokens (usage_logs)
  - Presets de system prompts

Este módulo NÃO importa FastAPI nem gateway.py e NÃO conhece regras de HTTP.
Importá-lo não abre conexão nenhuma: o banco só é acessado quando uma
função é chamada.
"""

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional

from dotenv import load_dotenv

load_dotenv()  # lê o .env (apenas carrega variáveis; não toca no banco)

# ---------------------------------------------------------------------------
# CONFIGURAÇÃO
# ---------------------------------------------------------------------------

DEFAULT_DB_PATH = Path(r"C:\Users\Vavi\Desktop\AI_World\data\DB_sqll\sqll_db")


def _get_db_path() -> Path:
    """Resolve o caminho do banco: variável DB_PATH do .env ou o valor padrão."""
    return Path(os.getenv("DB_PATH") or DEFAULT_DB_PATH)


@contextmanager
def _get_connection() -> Iterator[sqlite3.Connection]:
    """
    Abre uma conexão SQLite e a entrega dentro de um bloco `with`.

    - Trava de segurança: se o arquivo não existir, levanta FileNotFoundError.
      (sqlite3.connect() criaria um arquivo vazio em silêncio, gerando um
      "banco fantasma" sem tabelas.)
    - row_factory = sqlite3.Row  -> acesso às colunas por nome / dict(row)
    - PRAGMA foreign_keys = ON   -> necessário a CADA conexão para o
      ON DELETE CASCADE funcionar.
    - commit ao final, rollback em caso de exceção, close sempre.
    """
    db_path = _get_db_path()
    if not db_path.exists():
        raise FileNotFoundError(
            f"Banco de dados não encontrado em: {db_path}. "
            "Verifique DB_PATH no .env (o arquivo não será criado automaticamente)."
        )

    conn = sqlite3.connect(db_path)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# A. GESTÃO DE SESSÕES
# ---------------------------------------------------------------------------

def ensure_session(session_id: str, title: str = "Nova Conversa") -> None:
    """Garante que a sessão exista (evita violação de Foreign Key ao salvar mensagens)."""
    with _get_connection() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO sessions (session_id, title) VALUES (?, ?)",
            (session_id, title),
        )


def list_sessions() -> list[dict]:
    """Lista todas as sessões, da mais recente para a mais antiga."""
    with _get_connection() as conn:
        rows = conn.execute(
            "SELECT session_id, title, created_at FROM sessions ORDER BY created_at DESC"
        ).fetchall()
    return [dict(row) for row in rows]


def delete_session(session_id: str) -> bool:
    """
    Apaga a sessão. As mensagens vinculadas somem junto (ON DELETE CASCADE).
    Retorna True se alguma linha foi removida.
    """
    with _get_connection() as conn:
        cursor = conn.execute(
            "DELETE FROM sessions WHERE session_id = ?", (session_id,)
        )
        return cursor.rowcount > 0


# ---------------------------------------------------------------------------
# B. GESTÃO DE MENSAGENS E HISTÓRICO
# ---------------------------------------------------------------------------

def save_message(
    session_id: str,
    role: str,
    content: str,
    provider: Optional[str] = None,
    model: Optional[str] = None,
) -> int:
    """Salva uma mensagem (criando a sessão se preciso) e retorna o id gerado."""
    ensure_session(session_id)
    with _get_connection() as conn:
        cursor = conn.execute(
            "INSERT INTO messages (session_id, role, content, provider, model) "
            "VALUES (?, ?, ?, ?, ?)",
            (session_id, role, content, provider, model),
        )
        return cursor.lastrowid


def get_recent_messages(session_id: str, limit: int) -> list[dict[str, str]]:
    """
    Retorna as últimas `limit` mensagens em ordem cronológica, no formato
    exigido pelas APIs de IA: [{"role": "...", "content": "..."}, ...].

    Regra de economia: se limit <= 0, devolve [] sem sequer abrir o banco.
    """
    if limit <= 0:
        return []

    with _get_connection() as conn:
        rows = conn.execute(
            "SELECT role, content FROM messages "
            "WHERE session_id = ? ORDER BY id DESC LIMIT ?",
            (session_id, limit),
        ).fetchall()

    # A query traz da mais nova para a mais antiga; invertemos para cronológico.
    return [{"role": row["role"], "content": row["content"]} for row in reversed(rows)]


def get_full_history(session_id: str) -> list[dict]:
    """Retorna todas as mensagens da sessão, em ordem cronológica, para o Frontend."""
    with _get_connection() as conn:
        rows = conn.execute(
            "SELECT id, role, content, provider, model, created_at "
            "FROM messages WHERE session_id = ? ORDER BY id ASC",
            (session_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def clear_session_history(session_id: str) -> int:
    """
    Apaga as mensagens da sessão e retorna quantas foram removidas.
    A sessão e os registros de usage_logs são preservados (histórico de gastos).
    """
    with _get_connection() as conn:
        cursor = conn.execute(
            "DELETE FROM messages WHERE session_id = ?", (session_id,)
        )
        return cursor.rowcount


# ---------------------------------------------------------------------------
# C. AUDITORIA DE CONSUMO DE TOKENS
# ---------------------------------------------------------------------------

def log_usage(session_id: Optional[str], gateway_result: dict) -> None:
    """
    Grava o consumo de uma requisição em usage_logs.

    Aceita diretamente o dict retornado por chat_completion() ou o evento
    "done" de chat_completion_stream() do gateway.py.
    """
    usage = gateway_result.get("usage") or {}
    prompt_tokens = usage.get("prompt_tokens", 0) or 0
    completion_tokens = usage.get("completion_tokens", 0) or 0
    total_tokens = usage.get("total_tokens") or (prompt_tokens + completion_tokens)
    fallback_used = 1 if gateway_result.get("fallback_used", False) else 0

    with _get_connection() as conn:
        conn.execute(
            "INSERT INTO usage_logs "
            "(session_id, provider, model, prompt_tokens, completion_tokens, "
            "total_tokens, fallback_used) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                session_id,
                gateway_result["provider_used"],
                gateway_result["model_used"],
                prompt_tokens,
                completion_tokens,
                total_tokens,
                fallback_used,
            ),
        )


def get_usage_stats() -> dict:
    """
    Consumo acumulado agrupado por provedor/modelo (mais gastadores primeiro).

    Retorno:
        {
          "grand_total_tokens": int,
          "grand_total_requests": int,
          "by_model": [ {provider, model, total_requests, prompt_tokens,
                         completion_tokens, total_tokens, total_fallbacks}, ... ]
        }
    """
    with _get_connection() as conn:
        rows = conn.execute(
            "SELECT provider, model, "
            "COUNT(*) AS total_requests, "
            "COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens, "
            "COALESCE(SUM(completion_tokens), 0) AS completion_tokens, "
            "COALESCE(SUM(total_tokens), 0) AS total_tokens, "
            "COALESCE(SUM(fallback_used), 0) AS total_fallbacks "
            "FROM usage_logs GROUP BY provider, model "
            "ORDER BY total_tokens DESC"
        ).fetchall()

    by_model = [dict(row) for row in rows]
    return {
        "grand_total_tokens": sum(item["total_tokens"] for item in by_model),
        "grand_total_requests": sum(item["total_requests"] for item in by_model),
        "by_model": by_model,
    }


# ---------------------------------------------------------------------------
# D. PRESETS DE SYSTEM PROMPTS
# ---------------------------------------------------------------------------

def list_presets() -> list[dict]:
    """Lista todos os presets, em ordem alfabética pelo nome."""
    with _get_connection() as conn:
        rows = conn.execute(
            "SELECT id, name, system_prompt, created_at "
            "FROM prompt_presets ORDER BY name ASC"
        ).fetchall()
    return [dict(row) for row in rows]


def save_preset(name: str, system_prompt: str) -> None:
    """Cria o preset ou atualiza o texto se já existir um com o mesmo nome."""
    with _get_connection() as conn:
        conn.execute(
            "INSERT INTO prompt_presets (name, system_prompt) VALUES (?, ?) "
            "ON CONFLICT(name) DO UPDATE SET system_prompt = excluded.system_prompt",
            (name, system_prompt),
        )


def delete_preset(preset_id: int) -> bool:
    """Remove o preset pelo id. Retorna True se alguma linha foi removida."""
    with _get_connection() as conn:
        cursor = conn.execute(
            "DELETE FROM prompt_presets WHERE id = ?", (preset_id,)
        )
        return cursor.rowcount > 0
