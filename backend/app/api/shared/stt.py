from fastapi import APIRouter, UploadFile, File, HTTPException
from core.config import settings
from groq import Groq

router = APIRouter(prefix="/stt", tags=["speech-to-text"])

# Initialize Groq Client securely on backend
try:
    client = Groq(api_key=settings.GROQ_API_KEY)
except Exception as e:
    # If the API key isn't loaded correctly, catch it here but typically settings handles it
    client = None

# Whisper may hallucinate these strings on silence/noise — filter them out
_HALLUCINATION_PATTERNS = [
    "[blank_audio]", "[music]", "[noise]", "[silence]",
    "(music)", "(noise)", "♪", "♫", "[ Silence ]",
]

@router.post("")
async def transcribe_audio(file: UploadFile = File(...)):
    if not file.filename:
        raise HTTPException(status_code=400, detail="No file uploaded")
    
    if not client:
        raise HTTPException(status_code=500, detail="Groq client is not initialized")
    
    try:
        # Read file content into memory
        file_content = await file.read()
        
        # Call Groq's Whisper Large v3 Turbo with quality improvements:
        # - response_format="verbose_json" gives per-segment no_speech_prob to filter silence hallucinations
        # - language="en" pins transcription to English
        # - temperature=0.0 gives deterministic, less hallucinated output
        transcription = client.audio.transcriptions.create(
            file=(file.filename, file_content),
            model="whisper-large-v3-turbo",
            response_format="verbose_json",
            language="en",
            temperature=0.0,
        )

        # Filter out segments where Whisper itself is confident there is no speech
        segments = getattr(transcription, "segments", None) or []
        if segments:
            valid_texts = [
                seg.get("text", "") if isinstance(seg, dict) else getattr(seg, "text", "")
                for seg in segments
                if (seg.get("no_speech_prob", 0.0) if isinstance(seg, dict) else getattr(seg, "no_speech_prob", 0.0)) < 0.6
            ]
            text = " ".join(t.strip() for t in valid_texts).strip()
        else:
            text = transcription.text.strip() if transcription.text else ""

        # Filter Whisper hallucinations on silence/noise inputs
        lower = text.lower()
        if not text or any(pat.lower() in lower for pat in _HALLUCINATION_PATTERNS):
            return {"transcript": ""}

        return {"transcript": text}

    except Exception as e:
        print(f"Error in STT transcription: {e}")
        raise HTTPException(status_code=500, detail=str(e))

