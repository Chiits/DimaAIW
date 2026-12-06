"""
context_manager.py
==================
Camada de inteligência de contexto entre o main.py e o database.py.

Responsabilidades:
  - Montar a lista `messages` otimizada (System Prompt + janela deslizante
    do histórico + mensagem atual), aplicando a economia de tokens
  - Garantir a ordem correta de gravação (anti-duplicação da pergunta atual)
  - Consolidar o fim do turno (salvar a resposta e registrar o consumo)

Este módulo NÃO importa FastAPI nem gateway.py: conversa apenas com o
database.py. O resultado do gateway chega aqui como um simples dict.
"""

from typing import Optional

import database

TITLE_MAX_CHARS = 40  # tamanho do título automático da sessão


# ---------------------------------------------------------------------------
# FUNÇÕES AUXILIARES
# ---------------------------------------------------------------------------

def _make_title(text: str) -> str:
    """Gera um título curto (~40 caracteres) a partir da primeira pergunta."""
    one_line = " ".join(text.split())  # colapsa quebras de linha e espaços repetidos
    if len(one_line) <= TITLE_MAX_CHARS:
        return one_line
    return one_line[:TITLE_MAX_CHARS].rstrip() + "…"


# ---------------------------------------------------------------------------
# A. PREPARAÇÃO DO TURNO DO USUÁRIO
# ---------------------------------------------------------------------------

def prepare_user_turn(
    session_id: str,
    user_message: str,
    system_prompt: Optional[str] = None,
    history_limit: int = 4,
) -> list[dict[str, str]]:
    """
    Monta a lista `messages` pronta para o gateway.py e grava a pergunta
    do usuário no banco.

    Ordem obrigatória (anti-duplicação):
        1. buscar o histórico recente
        2. SÓ DEPOIS salvar a mensagem atual
    Se a ordem fosse invertida, a pergunta atual voltaria dentro do histórico
    e seria enviada duas vezes à IA.
    """
    # 1. Validação e limpeza
    clean_user_message = (user_message or "").strip()
    if not clean_user_message:
        raise ValueError("A mensagem do usuário não pode estar vazia.")
    if history_limit < 0:
        history_limit = 0

    # 2. Montagem da lista `messages`
    messages: list[dict[str, str]] = []

    # 2a. System prompt fixo no topo (se fornecido e não vazio)
    if system_prompt and system_prompt.strip():
        messages.append({"role": "system", "content": system_prompt.strip()})

    # 2b. Janela deslizante. history_limit == 0 -> "Pergunta Isolada":
    #     nem consulta o banco, economizando 100% do contexto acumulado.
    if history_limit > 0:
        for item in database.get_recent_messages(session_id, history_limit):
            # Repassa apenas role/content: provedores rejeitam campos extras.
            messages.append({"role": item["role"], "content": item["content"]})

    # 2c. Mensagem atual no final
    messages.append({"role": "user", "content": clean_user_message})

    # 3. Persistência da entrada (somente DEPOIS da consulta ao histórico)
    #    ensure_session com título usa INSERT OR IGNORE: se a sessão for nova,
    #    nasce já com o título da primeira pergunta; se já existir, nada muda.
    database.ensure_session(session_id, _make_title(clean_user_message))
    database.save_message(
        session_id=session_id,
        role="user",
        content=clean_user_message,
    )

    # 4. Retorno
    return messages


# ---------------------------------------------------------------------------
# B. FINALIZAÇÃO DO TURNO DO ASSISTENTE
# ---------------------------------------------------------------------------

def finalize_assistant_turn(
    session_id: str,
    reply_text: str,
    gateway_result: dict,
) -> None:
    """
    Fecha o turno: salva a resposta do assistente e registra o consumo.

    Chamada pelo main.py quando chat_completion() termina ou quando
    chat_completion_stream() emite o evento {"type": "done", ...}.
    O consumo é registrado mesmo se a resposta vier vazia ou houver fallback
    (os tokens foram gastos de qualquer forma).
    """
    try:
        if reply_text and reply_text.strip():
            database.save_message(
                session_id=session_id,
                role="assistant",
                content=reply_text,
                provider=gateway_result.get("provider_used"),
                model=gateway_result.get("model_used"),
            )
    finally:
        # Mesmo que salvar a resposta falhe, o gasto de tokens fica auditado.
        database.log_usage(session_id=session_id, gateway_result=gateway_result)


# ---------------------------------------------------------------------------
# C. ESTIMATIVA RÁPIDA DE TOKENS
# ---------------------------------------------------------------------------

def estimate_input_tokens(messages: list[dict[str, str]]) -> int:
    """
    Estimativa grosseira (~4 caracteres por token), sem dependências externas.
    Útil como prévia do tamanho do contexto quando um provedor gratuito não
    devolve o campo `usage` no modo streaming.
    """
    return sum(len(m.get("content", "")) for m in messages) // 4
