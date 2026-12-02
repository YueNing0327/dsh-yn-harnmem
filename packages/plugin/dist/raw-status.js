export function renderRawStatus(text,rawHealth,searchHealth){
  if(rawHealth&&(rawHealth.failures||rawHealth.unresolvedSessions))return text+'\nraw.flush: '+JSON.stringify(rawHealth);
  return searchHealth?.skippedRecovery?text+'\nraw.search: '+JSON.stringify(searchHealth):text;
}
