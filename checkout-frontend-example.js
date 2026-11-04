// Call this from the Visio Plus / Deluxe purchase buttons.
async function startVisioCheckout(plan) {
  const response = await fetch('/api/create-checkout-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.url) throw new Error(data.error || 'Unable to start checkout.');
  window.location.assign(data.url);
}

// Example button handlers:
// plusButton.addEventListener('click', () => startVisioCheckout('plus'));
// deluxeButton.addEventListener('click', () => startVisioCheckout('deluxe'));
