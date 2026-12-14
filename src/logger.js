// Logger estruturado em JSON por linha para a saída padrão (tech_spec §10.3/§13.1).
// Os chamadores são responsáveis por mascarar dados sensíveis antes de logar:
// nunca logar conteúdo da conversa, telefone completo, chaves ou embeddings.

export function maskIdentifier(value) {
  if (value == null) return null;
  const text = String(value);
  if (text.length <= 4) return '***';
  return `***${text.slice(-4)}`;
}

export function maskPhone(value) {
  if (value == null) return null;
  const digits = String(value).replace(/\D/g, '');
  return digits ? maskIdentifier(digits) : null;
}

// Tipo do erro para logs estruturados (nunca vaza mensagem/conteúdo).
export function errorType(err) {
  return err && typeof err.name === 'string' && err.name ? err.name : 'Error';
}

function writeLine(destination, level, event, fields) {
  const entry = {
    ...(fields && typeof fields === 'object' ? fields : {}),
    timestamp: new Date().toISOString(),
    level,
    event,
  };
  destination.write(`${JSON.stringify(entry)}\n`);
}

export function createLogger(destination = process.stdout) {
  return {
    debug(event, fields) {
      writeLine(destination, 'debug', event, fields);
    },
    info(event, fields) {
      writeLine(destination, 'info', event, fields);
    },
    warn(event, fields) {
      writeLine(destination, 'warn', event, fields);
    },
    error(event, fields) {
      writeLine(destination, 'error', event, fields);
    },
  };
}
