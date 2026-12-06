"""
gateway.py
==========
Camada de comunicação com os provedores externos de IA.

Responsabilidades:
  - Mapear o nome do provedor -> base_url + chave de API (.env)
  - Enviar a requisição usando o cliente compatível com a API da OpenAI
  - Suportar resposta completa e streaming
  - Aplicar fallback automático em caso de 429 / 5xx / timeout / falha de conexão
  - Devolver os metadados de consumo (usage) para o main.py gravar no banco

Este arquivo NÃO conhece rotas HTTP (isso é papel do main.py) e NÃO acessa
o banco de dados (isso é papel do database.py / context_manager.py).
"""

import os
from typing import Any, AsyncIterator, Optional

from dotenv import load_dotenv
from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AsyncOpenAI,
    RateLimitError,
)

load_dotenv()  # lê o arquivo .env da pasta do projeto

# ---------------------------------------------------------------------------
# CONFIGURAÇÃO
# ---------------------------------------------------------------------------

REQUEST_TIMEOUT = 30.0  # segundos (regra de segurança nº 2 da especificação)

# Tabela de roteamento: nome do provedor -> URL base e nome da variável de ambiente
PROVIDERS: dict[str, dict[str, str]] = {
    "openrouter": {
        "base_url": "https://openrouter.ai/api/v1",
        "env_key": "OPENROUTER_API_KEY",
    },
    "gemini": {
        "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "env_key": "GEMINI_API_KEY",
    },
    "nvidia": {
        "base_url": "https://integrate.api.nvidia.com/v1",
        "env_key": "NVIDIA_API_KEY",
    },
    "groq": {
        "base_url": "https://api.groq.com/openai/v1",
        "env_key": "GROQ_API_KEY",
    },
}

# Modelos favoritos pré-cadastrados (usados em GET /api/providers).
# Ajuste livremente: os nomes de modelo mudam com frequência nos provedores.
FAVORITE_MODELS: dict[str, list[str]] = {
    "openrouter": ["openrouter/free", "deepseek/deepseek-v4.1-flash-1017", "google/gemini-4-carbon","anthropic/claude-haiku-5.5", 
                "anthropic/claude-sonnet-latest", "anthropic/claude-opus-5.5", "openai/gpt-6.2-astra"],
    "gemini": ["gemini-flash-lite-latest", "gemini-3.8-flash", "gemini-pro-latest", "gemini-4-hydrogen"],
    "nvidia": ["meta/llama-3.1-70b-instruct"],
    "groq": ["llama-3.3-70b-versatile"],
}

# Reserva gratuita usada quando o provedor escolhido falha.
# Pode ser sobrescrita pelo .env sem mexer no código.
# OBS: a spec cita gemini-1.5-flash, mas esse modelo foi aposentado pelo Google;
# confira no AI Studio qual modelo "flash" está disponível para você.
FALLBACK_PROVIDER = os.getenv("FALLBACK_PROVIDER", "openrouter")
FALLBACK_MODEL = os.getenv("FALLBACK_MODEL", "openrouter/free")


# ---------------------------------------------------------------------------
# EXCEÇÕES PRÓPRIAS
# ---------------------------------------------------------------------------

class GatewayError(Exception):
    """Erro genérico do gateway (o main.py pode converter em HTTPException)."""

    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


class ProviderNotConfiguredError(GatewayError):
    """Provedor desconhecido ou sem chave de API no .env."""

    def __init__(self, message: str):
        super().__init__(message, status_code=400)


# ---------------------------------------------------------------------------
# FUNÇÕES AUXILIARES
# ---------------------------------------------------------------------------

def get_active_providers() -> dict[str, list[str]]:
    """Retorna só os provedores que têm chave configurada, com seus modelos favoritos."""
    return {
        name: FAVORITE_MODELS.get(name, [])
        for name, cfg in PROVIDERS.items()
        if os.getenv(cfg["env_key"])
    }


def _build_client(provider: str) -> AsyncOpenAI:
    """Cria o cliente apontando para a base_url e a chave do provedor."""
    cfg = PROVIDERS.get(provider)
    if cfg is None:
        raise ProviderNotConfiguredError(f"Provedor desconhecido: '{provider}'.")

    api_key = os.getenv(cfg["env_key"])
    if not api_key:
        raise ProviderNotConfiguredError(
            f"Provedor '{provider}' sem chave configurada ({cfg['env_key']} no .env)."
        )

    # max_retries=0: quem decide retentar (via fallback) somos nós, não o SDK.
    return AsyncOpenAI(
        base_url=cfg["base_url"],
        api_key=api_key,
        timeout=REQUEST_TIMEOUT,
        max_retries=0,
    )


def _should_fallback(exc: Exception) -> bool:
    """
    Decide se o erro justifica tentar o provedor de reserva.
    Fallback: 429, 5xx, timeout e falha de conexão.
    Sem fallback: 400/401/403/404 (erro nosso: chave errada, modelo inexistente...),
    pois a reserva não resolveria e só esconderia o problema.
    """
    if isinstance(exc, (RateLimitError, APITimeoutError, APIConnectionError)):
        return True
    if isinstance(exc, APIStatusError):
        return exc.status_code == 429 or exc.status_code >= 500
    return False


def _fallback_available(provider: str, model: str) -> bool:
    """Há reserva configurada e ela é diferente do que acabou de falhar?"""
    if provider == FALLBACK_PROVIDER and model == FALLBACK_MODEL:
        return False
    cfg = PROVIDERS.get(FALLBACK_PROVIDER)
    return bool(cfg and os.getenv(cfg["env_key"]))


def _extract_usage(usage: Optional[Any]) -> dict[str, int]:
    """Converte o objeto usage do SDK num dict simples (tolera None)."""
    if usage is None:
        return {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    prompt = getattr(usage, "prompt_tokens", 0) or 0
    completion = getattr(usage, "completion_tokens", 0) or 0
    total = getattr(usage, "total_tokens", None) or (prompt + completion)
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": total,
    }


def _to_gateway_error(exc: Exception) -> GatewayError:
    """Traduz exceções do SDK exibindo a mensagem real retornada pelo provedor."""
    if isinstance(exc, APITimeoutError):
        return GatewayError(f"Tempo limite ({REQUEST_TIMEOUT}s) excedido.", 504)
    if isinstance(exc, APIConnectionError):
        return GatewayError("Falha de conexão com o provedor.", 502)
    if isinstance(exc, APIStatusError):
        detail = ""
        if isinstance(exc.body, dict):
            err = exc.body.get("error", exc.body)
            detail = err.get("message", "") if isinstance(err, dict) else str(err)
        elif exc.message:
            detail = exc.message
        suffix = f" — {detail}" if detail else ""
        return GatewayError(f"HTTP {exc.status_code}{suffix}", exc.status_code)
    return GatewayError(f"Erro inesperado no gateway: {exc}", 500)

# ---------------------------------------------------------------------------
# CHAMADA COMPLETA (stream = false)
# ---------------------------------------------------------------------------

async def _call_once(provider: str, model: str, messages: list[dict]) -> dict:
    """Uma tentativa de chamada completa, sem fallback."""
    client = _build_client(provider)
    response = await client.chat.completions.create(
        model=model,
        messages=messages,
        stream=False,
    )
    return {
        "reply": response.choices[0].message.content or "",
        "provider_used": provider,
        "model_used": model,
        "usage": _extract_usage(response.usage),
        "fallback_used": False,
    }


async def chat_completion(provider: str, model: str, messages: list[dict]) -> dict:
    """
    Envia a conversa ao provedor e devolve a resposta completa.
    Se o provedor falhar (429/5xx/timeout), tenta a reserva e sinaliza em
    'fallback_used' + 'provider_used' quem realmente respondeu.
    """
    try:
        return await _call_once(provider, model, messages)

    except GatewayError:
        raise  # provedor sem chave / desconhecido: não adianta fallback

    except Exception as exc:
        if _should_fallback(exc) and _fallback_available(provider, model):
            try:
                result = await _call_once(FALLBACK_PROVIDER, FALLBACK_MODEL, messages)
                result["fallback_used"] = True
                result["fallback_reason"] = f"{provider}/{model} falhou: {type(exc).__name__}"
                return result
            except Exception as fb_exc:
                raise _to_gateway_error(fb_exc) from fb_exc
        raise _to_gateway_error(exc) from exc


# ---------------------------------------------------------------------------
# STREAMING (stream = true)
# ---------------------------------------------------------------------------

async def _stream_once(
    provider: str, model: str, messages: list[dict]
) -> AsyncIterator[dict]:
    """
    Uma tentativa de streaming, sem fallback.
    Emite eventos:
      {"type": "chunk", "text": "..."}                 -> pedaço de texto
      {"type": "done", "provider_used", "model_used", "usage": {...}}  -> fim
    """
    client = _build_client(provider)

    # Apenas OpenRouter e Groq suportam stream_options de forma confiável;
    # Gemini e NVIDIA podem rejeitar ou travar o stream com esse parâmetro.
    extra_kwargs = {}
    if provider in ("openrouter", "groq"):
        extra_kwargs["stream_options"] = {"include_usage": True}

    stream = await client.chat.completions.create(
        model=model,
        messages=messages,
        stream=True,
        **extra_kwargs,
    )

    usage = None
    async for chunk in stream:
        if getattr(chunk, "usage", None):
            usage = chunk.usage
        if chunk.choices:
            text = chunk.choices[0].delta.content
            if text:
                yield {"type": "chunk", "text": text}

    yield {
        "type": "done",
        "provider_used": provider,
        "model_used": model,
        "usage": _extract_usage(usage),
    }


async def chat_completion_stream(
    provider: str, model: str, messages: list[dict]
) -> AsyncIterator[dict]:
    """
    Streaming com fallback.
    O fallback só é possível ANTES do primeiro pedaço de texto ser enviado:
    depois disso o Frontend já recebeu parte da resposta, e trocar de
    provedor no meio misturaria duas respostas diferentes.
    """
    started = False  # já emitimos algum chunk ao Frontend?
    try:
        async for event in _stream_once(provider, model, messages):
            if event["type"] == "chunk":
                started = True
            yield event
        return

    except GatewayError:
        raise

    except Exception as exc:
        if started or not (_should_fallback(exc) and _fallback_available(provider, model)):
            raise _to_gateway_error(exc) from exc

        # Falhou antes de enviar qualquer coisa -> tenta a reserva
        try:
            async for event in _stream_once(FALLBACK_PROVIDER, FALLBACK_MODEL, messages):
                if event["type"] == "done":
                    event["fallback_used"] = True
                    event["fallback_reason"] = f"{provider}/{model} falhou: {type(exc).__name__}"
                yield event
        except Exception as fb_exc:
            raise _to_gateway_error(fb_exc) from fb_exc
