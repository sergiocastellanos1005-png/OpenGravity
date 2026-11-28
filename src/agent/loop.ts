import { memory, Message } from './memory.js';
import { chatCompletion } from './llm.js';
import { executeTool } from '../tools/index.js';
import { getSystemPrompt } from './system.js';

const MAX_ITERATIONS = 15;
const userLocks = new Set<number>();

function parseMessageForLLM(msg: Message) {
    if (msg.role === 'assistant' || msg.role === 'tool') {
        try {
            const parsed = JSON.parse(msg.content);
            if (msg.role === 'assistant' && parsed.tool_calls) {
                return { role: 'assistant', content: null, tool_calls: parsed.tool_calls };
            }
            if (msg.role === 'tool' && parsed.tool_call_id) {
                return { role: 'tool', content: String(parsed.content), tool_call_id: parsed.tool_call_id };
            }
        } catch (e) {}
    }
    
    // VISIÓN: Si el mensaje de usuario contiene una URL de imagen especial
    if (msg.role === 'user' && msg.content.includes('[IMAGEN_URL:')) {
        const urlMatch = msg.content.match(/\[IMAGEN_URL:(.*?)\]/);
        const url = urlMatch ? urlMatch[1] : null;
        const cleanContent = msg.content.replace(/\[IMAGEN_URL:.*?\]/, "").trim();
        
        if (url) {
            return {
                role: 'user',
                content: [
                    { type: 'text', text: cleanContent || "Analiza esta imagen." },
                    { type: 'image_url', image_url: { url: url } }
                ]
            };
        }
    }

    if (msg.role === 'tool') return null;
    return { role: msg.role, content: msg.content };
}

export async function processUserMessage(userId: number, text: string): Promise<string> {
    if (userLocks.has(userId)) {
        return "Todavía estoy procesando tu mensaje anterior. Por favor, dame un momento.";
    }
    
    userLocks.add(userId);
    try {
        memory.addMessage(userId, 'user', text);

        let iterations = 0;
        const usedTools = new Set<string>();

        // Cargamos historial y contexto inicial
        const history = memory.getHistory(userId, 15);
        const now = new Date();
        const dateStr = now.toLocaleDateString('es-ES', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        
        const userProfile = memory.getProfile(userId);
        const systemPrompt = getSystemPrompt(userProfile || undefined);
        
        // El array messages se inicializa una vez y preserva los resultados de herramientas entre iteraciones
        const messages: any[] = [
            { role: 'system', content: `${systemPrompt}\n\nFECHA Y HORA ACTUAL: ${dateStr}` },
            ...history.map(parseMessageForLLM).filter(Boolean)
        ];
        
        while (iterations < MAX_ITERATIONS) {
            iterations++;

            try {
                const responseMessage = await chatCompletion(messages) as any;

                if (!responseMessage) {
                    return "Lo siento, el motor de inteligencia artificial no devolvió una respuesta válida.";
                }

                // 1. Compatibilidad: Si el modelo emitió el llamado en texto <function(nombre)={args}></function>
                if (responseMessage.content && responseMessage.content.includes('<function(')) {
                    const funcRegex = /<function\((\w+)\)=(.*?)><\/function>/gs;
                    let match;
                    let toolResults = "";
                    while ((match = funcRegex.exec(responseMessage.content)) !== null) {
                        const functionName = match[1];
                        let functionArgs: any = {};
                        try {
                            functionArgs = JSON.parse(match[2].trim());
                        } catch {
                            try {
                                functionArgs = JSON.parse(match[2].trim().replace(/\n/g, '\\n'));
                            } catch {}
                        }
                        try {
                            console.log(`🔨 Ejecutando herramienta textual: ${functionName}`, functionArgs);
                            const res = await executeTool(functionName, userId, functionArgs);
                            const resStr = typeof res === 'string' ? res : JSON.stringify(res);
                            toolResults += `\n[Resultado de ${functionName}]:\n${resStr}\n`;
                        } catch (err: any) {
                            console.warn(`Error ejecutando ${functionName}:`, err.message);
                            toolResults += `\n[Error en ${functionName}]: ${err.message}\n`;
                        }
                    }

                    if (toolResults) {
                        messages.push({
                            role: 'assistant',
                            content: responseMessage.content
                        });
                        messages.push({
                            role: 'user',
                            content: `[Información obtenida en tiempo real de las herramientas]:\n${toolResults}\nPor favor responde ahora a mi pregunta usando estos datos de manera amigable y clara.`
                        });
                        continue;
                    }
                }

                // 2. Herramientas estructuradas estándar (tool_calls)
                if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
                    const toolNames = responseMessage.tool_calls.map((tc: any) => tc.function?.name || tc.name);
                    for (const name of toolNames) {
                        const count = [...usedTools].filter(t => t === name).length;
                        if (count >= 5) {
                            return "He intentado resolver esto varias veces sin éxito. Por favor, intenta preguntar de otra forma.";
                        }
                        usedTools.add(name);
                    }

                    memory.addMessage(userId, 'assistant', JSON.stringify({
                        tool_calls: responseMessage.tool_calls
                    }));

                    messages.push({
                        role: 'assistant',
                        content: responseMessage.content || null,
                        tool_calls: responseMessage.tool_calls
                    });

                    for (const toolCall of responseMessage.tool_calls) {
                        const tc = toolCall as any;
                        const functionName = tc.function?.name || tc.name;
                        let functionArgs = {};
                        try {
                            functionArgs = JSON.parse(tc.function?.arguments || '{}');
                        } catch (e) {
                            const cleaned = (tc.function?.arguments || '{}').replace(/\n/g, '\\n');
                            try {
                                functionArgs = JSON.parse(cleaned);
                            } catch {
                                const errMsg = "Error: Formato de argumentos inválido.";
                                memory.addMessage(userId, 'tool', JSON.stringify({
                                    tool_call_id: toolCall.id,
                                    name: functionName,
                                    content: errMsg
                                }));
                                messages.push({
                                    role: 'tool',
                                    tool_call_id: toolCall.id,
                                    content: errMsg
                                });
                                continue;
                            }
                        }
                        
                        try {
                            console.log(`🔨 Ejecutando herramienta structured: ${functionName}`, functionArgs);
                            const result = await executeTool(functionName, userId, functionArgs);
                            const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
                            memory.addMessage(userId, 'tool', JSON.stringify({
                                tool_call_id: toolCall.id,
                                name: functionName,
                                content: resultStr
                            }));
                            messages.push({
                                role: 'tool',
                                tool_call_id: toolCall.id,
                                content: resultStr
                            });
                        } catch (error: any) {
                            const errorMsg = `Error: ${error.message}`;
                            memory.addMessage(userId, 'tool', JSON.stringify({
                                tool_call_id: toolCall.id,
                                name: functionName,
                                content: errorMsg
                            }));
                            messages.push({
                                role: 'tool',
                                tool_call_id: toolCall.id,
                                content: errorMsg
                            });
                        }
                    }
                    continue;
                }

                // 3. Respuesta final de texto
                let finalContent = responseMessage.content;
                if (!finalContent || finalContent.trim().length === 0) {
                    finalContent = "Disculpa, no pude procesar la respuesta adecuadamente. ¿Podrías intentar de nuevo o preguntar de otra forma?";
                }

                // Limpiar cualquier residuo de etiquetas <function> si quedaron en la respuesta
                finalContent = finalContent.replace(/<function\(.*?\)><\/function>/gs, '').trim();

                memory.addMessage(userId, 'assistant', finalContent);
                return finalContent;

            } catch (error: any) {
                console.error("❌ Error en el bucle del agente:", error);
                if (error.message && error.message.includes("saturados")) {
                    return error.message;
                }
                return "He tenido un problema técnico procesando tu mensaje. Por favor, intenta de nuevo.";
            }
        }

        return "He realizado varios pasos buscando resolver tu solicitud pero no pude completarla. ¿Podrías especificar qué dato necesitas exactamente?";
    } finally {
        userLocks.delete(userId);
    }
}
