"""
main.py
=======
Ponto de entrada HTTP do Local AI Gateway (FastAPI).

Orquestra os módulos já prontos:
    Frontend  ->  main.py  ->  context_manager.py  ->  database.py
                       \\->  gateway.py  ->  provedores externos de IA

Aqui ficam APENAS: rotas, validação (Pydantic), CORS, tradução de exceções
para status HTTP e formatação das respostas (JSON e SSE). A lógica de
contexto, banco e provedores continua nos seus próprios módulos.

Para rodar:
    python main.py
    # ou
    uvicorn main:app --reload
"""

import json
from typing import AsyncIterator, Optional

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

import context_manager
import database
import gateway

# ---------------------------------------------------------------------------
# CONFIGURAÇÃO DO APP E MIDDLEWARES
# ---------------------------------------------------------------------------

app = FastAPI(title="Local AI Gateway")

# CORS liberado: uso estritamente local (Live Server em 127.0.0.1:5500,
# arquivo aberto direto no navegador, ou servido pelo próprio FastAPI).
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# TRADUÇÃO GLOBAL DE EXCEÇÕES -> STATUS HTTP
# ---------------------------------------------------------------------------

@app.exception_handler(ValueError)
async def value_error_handler(request: Request, exc: ValueError) -> JSONResponse:
    """Entrada inválida (ex.: mensagem vazia) -> 400."""
    return JSONResponse(status_code=400, content={"detail": str(exc)})


@app.exception_handler(gateway.GatewayError)
async def gateway_error_handler(request: Request, exc: gateway.GatewayError) -> JSONResponse:
    """Falha ao falar com o provedor de IA -> status definido pelo gateway."""
    return JSONResponse(status_code=exc.status_code, content={"detail": str(exc)})


@app.exception_handler(FileNotFoundError)
async def file_not_found_handler(request: Request, exc: FileNotFoundError) -> JSONResponse:
    """Banco SQLite ausente -> 500."""
    return JSONResponse(status_code=500, content={"detail": str(exc)})


# ---------------------------------------------------------------------------
# SCHEMAS (Pydantic)
# ---------------------------------------------------------------------------

class ChatRequest(BaseModel):
    session_id: str
    provider: str
    model: str
    user_message: str
    system_prompt: Optional[str] = None
    history_limit: int = 4  # 0 = modo pergunta isolada
    stream: bool = True


class PresetRequest(BaseModel):
    name: str
    system_prompt: str


# ---------------------------------------------------------------------------
# A. SAÚDE E PROVEDORES
# ---------------------------------------------------------------------------

@app.get("/api/health")
def health() -> dict:
    """Confirma que o servidor está de pé e que o banco é acessível."""
    database.list_sessions()  # levanta FileNotFoundError se o banco não existir
    return {"status": "ok", "database": "connected"}


@app.get("/api/providers")
def providers() -> dict:
    """Provedores com chave no .env e seus modelos favoritos."""
    return gateway.get_active_providers()


# ---------------------------------------------------------------------------
# B. CHAT
# ---------------------------------------------------------------------------

def _sse(payload: dict) -> str:
    """Formata um dict como evento Server-Sent Events."""
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


@app.post("/api/chat")
async def chat(req: ChatRequest):
    """Executa o turno completo: prepara contexto -> chama a IA -> grava resposta e consumo."""

    # 1. Preparação (comum aos dois modos). Se a mensagem for vazia, o
    #    ValueError vira HTTP 400 pelo handler global, antes de qualquer streaming.
    messages = context_manager.prepare_user_turn(
        session_id=req.session_id,
        user_message=req.user_message,
        system_prompt=req.system_prompt,
        history_limit=req.history_limit,
    )

    # 2. Modo completo (JSON)
    if not req.stream:
        result = await gateway.chat_completion(
            provider=req.provider,
            model=req.model,
            messages=messages,
        )
        context_manager.finalize_assistant_turn(
            session_id=req.session_id,
            reply_text=result["reply"],
            gateway_result=result,
        )
        return result

    # 3. Modo streaming (SSE)
    async def event_generator() -> AsyncIterator[str]:
        chunks: list[str] = []  # acumula o texto para gravar a resposta inteira no final
        try:
            async for event in gateway.chat_completion_stream(
                provider=req.provider,
                model=req.model,
                messages=messages,
            ):
                if event["type"] == "chunk":
                    chunks.append(event["text"])

                elif event["type"] == "done":
                    usage = event["usage"]
                    # Alguns provedores gratuitos omitem `usage` no stream:
                    # usamos a estimativa local para não registrar consumo zerado.
                    if usage["prompt_tokens"] == 0:
                        usage["prompt_tokens"] = context_manager.estimate_input_tokens(messages)
                        usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]

                    context_manager.finalize_assistant_turn(
                        session_id=req.session_id,
                        reply_text="".join(chunks),
                        gateway_result=event,
                    )

                yield _sse(event)

        except gateway.GatewayError as exc:
            # O status HTTP 200 já foi enviado; o erro segue como evento SSE
            # para o Frontend exibi-lo sem a conexão cair de forma abrupta.
            yield _sse({"type": "error", "detail": str(exc)})
        except Exception as exc:  # ex.: falha de banco ao finalizar o turno
            yield _sse({"type": "error", "detail": f"Erro interno: {exc}"})

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ---------------------------------------------------------------------------
# C. SESSÕES, HISTÓRICO E AUDITORIA
# ---------------------------------------------------------------------------

@app.get("/api/sessions")
def get_sessions() -> list[dict]:
    return database.list_sessions()


@app.delete("/api/sessions/{session_id}")
def remove_session(session_id: str) -> dict:
    if not database.delete_session(session_id):
        raise HTTPException(status_code=404, detail="Sessão não encontrada")
    return {"status": "deleted"}


@app.get("/api/history/{session_id}")
def get_history(session_id: str) -> list[dict]:
    return database.get_full_history(session_id)


@app.delete("/api/history/{session_id}")
def clear_history(session_id: str) -> dict:
    count = database.clear_session_history(session_id)
    return {"deleted_messages": count}


@app.get("/api/stats")
def get_stats() -> dict:
    return database.get_usage_stats()


# ---------------------------------------------------------------------------
# D. PRESETS DE SYSTEM PROMPTS
# ---------------------------------------------------------------------------

@app.get("/api/presets")
def get_presets() -> list[dict]:
    return database.list_presets()


@app.post("/api/presets")
def create_preset(req: PresetRequest) -> dict:
    name = req.name.strip()
    system_prompt = req.system_prompt.strip()
    if not name or not system_prompt:
        raise ValueError("Os campos 'name' e 'system_prompt' não podem estar vazios.")
    database.save_preset(name, system_prompt)
    return {"status": "saved"}


@app.delete("/api/presets/{preset_id}")
def remove_preset(preset_id: int) -> dict:
    if not database.delete_preset(preset_id):
        raise HTTPException(status_code=404, detail="Preset não encontrado")
    return {"status": "deleted"}


# ---------------------------------------------------------------------------
# EXECUÇÃO DO SERVIDOR
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
