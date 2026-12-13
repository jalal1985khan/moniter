// Session choices only. The server evaluates each decision against its saved snapshot.
function setupRiskControls(form,settings) {
  const group=document.getElementById('sessionRisk');
  const values=settings.riskControls;
  const fields=['budget','lossLimit','profitTarget','timeLimitMin'];
  const inputs={};
  for(const key of [...fields,'target2x','afterSettlement']) {
    const input=group.querySelector('[data-risk="'+key+'"]');
    inputs[key]=input;
    input.checked=values?.[key] ?? (key==='afterSettlement' ? true :
      !['profitTarget','timeLimitMin'].includes(key) || Number(settings[key])>0);
  }
  function refresh(){
    for(const key of fields) {
      const field=form.elements[key];
      field.disabled=!inputs[key].checked;
      field.required=inputs[key].checked;
      field.min=key==='timeLimitMin'?'1':'0.01';
      field.style.opacity=field.disabled?'0.5':'1';
    }
    const loss=inputs.budget.checked || inputs.lossLimit.checked;
    inputs.afterSettlement.disabled=!loss;
    group.querySelector('small').textContent=!loss ?
      'No budget or stop-loss is enabled. The entire game balance can be lost.' :
      inputs.afterSettlement.checked ?
      'Full stakes are allowed until a limit is reached. A single settled loss may exceed the remaining allowance.' :
      'The backend skips a position if its risk exceeds the remaining allowance.';
  }
  group.addEventListener('change',refresh);
  refresh();
  return data=>{
    data.riskControls=Object.fromEntries(Object.entries(inputs).map(([key,input])=>[key,input.checked]));
    for(const key of fields) if(!inputs[key].checked) data[key]=0;
  };
}
