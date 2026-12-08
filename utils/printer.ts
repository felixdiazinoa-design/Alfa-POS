import { trackCheckoutPrint } from '../services/CheckoutPrintTracking';
import { notifyBrowserPrint } from '../services/printer/BrowserPrint';
import { PrintOutputError, runPrintTask } from '../services/printer/PrintFeedback';
import { Transaction, BusinessConfig, Reservation, CartItem, Table, CashMovement } from '../types';
import { PrintRouterService } from '../services/printer/PrintRouterService';
import { buildEscPosCashDrawerPayload, buildEscPosCashMovementReceiptPayload, buildEscPosComandaPayload, buildEscPosReservationPayload, buildEscPosSubtotalPayload, buildEscPosTicketPayload, buildEscPosVoucherPayload, shouldOpenDrawerForTransaction } from '../services/printer/EscPosFormatter';
import { shouldSuppressBrowserPrintFallback } from '../services/printer/PrintRuntime';
import { dbAdapter } from '../services/db';
import { calculateTaxBreakdownFromItems, calculateTransactionFiscalSummary, consolidateTaxBreakdownForDisplay, formatTaxLineLabel } from './fiscalBreakdown';
import { resolveLineDiscountPresentation } from './lineDiscountPresentation';
import { buildPaymentReceiptPresentation, buildPaymentSettlementSummary } from './paymentSettlement';
import { getTerminalSnapshotSellers, resolveTerminalSellerName } from './terminalSnapshotSellers';
import { normalizePrintCopies, resolveConfiguredPrintCopies, resolveTransactionPrintKind } from './printCopies';
import { resolveGlobalDiscountLabel } from './globalDiscountPresentation';
import { resolveReceiptCouponCodes } from './receiptCouponPresentation';
import { formatReceiptVariant, receiptModifiersWithoutVariant } from './receiptVariant';
import { formatAdvanceMethodLabel, resolveReservationAdvances, sumReservationAdvances } from './reservationAdvance';

const delay = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const openCashDrawerForTransaction = async (
    transaction: Transaction,
    config: BusinessConfig
): Promise<'NOT_REQUIRED' | 'OPENED' | 'FAILED'> => {
    if (!shouldOpenDrawerForTransaction(transaction, config)) {
        return 'NOT_REQUIRED';
    }

    const opened = await PrintRouterService.routeAndPrintEscPos({
        config,
        escPosBase64: buildEscPosCashDrawerPayload(),
        role: 'TICKET',
        terminalId: transaction.terminalId,
        jobType: 'CASH_DRAWER',
        referenceId: transaction.id,
        copies: 1,
    });

    return opened ? 'OPENED' : 'FAILED';
};

const printCashMovementReceiptInternal = async (
    movement: CashMovement,
    config: BusinessConfig,
): Promise<boolean> => {
    const escPosBase64 = buildEscPosCashMovementReceiptPayload(movement, config);
    if (!escPosBase64) return false;

    return PrintRouterService.routeAndPrintEscPos({
        config,
        escPosBase64,
        role: 'TICKET',
        terminalId: movement.terminalId,
        jobType: 'CASH_MOVEMENT_RECEIPT',
        referenceId: movement.id,
        copies: 1,
    });
};

const escapeHtml = (value: string): string => {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

const normalizeVoucherText = (value?: string): string => {
    return String(value || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trimEnd();
};

const buildGatewayVoucherHtml = (providerLabel: string, copyLabel: string, voucherText: string): string => `
    <!DOCTYPE html>
    <html>
    <head>
        <title>${escapeHtml(providerLabel)} - ${escapeHtml(copyLabel)}</title>
        <style>
            @page { size: 80mm auto; margin: 0; }
            body {
                font-family: 'Courier New', Courier, monospace;
                width: 72mm;
                margin: 0 auto;
                padding: 4mm;
                font-size: 12px;
                line-height: 1.25;
                color: #000;
                background: #fff;
            }
            .header {
                text-align: center;
                margin-bottom: 8px;
            }
            .title {
                font-size: 16px;
                font-weight: 900;
                text-transform: uppercase;
            }
            .subtitle {
                font-size: 11px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.08em;
                margin-top: 4px;
            }
            .divider {
                border-top: 1px dashed #000;
                margin: 8px 0;
            }
            pre {
                white-space: pre-wrap;
                word-break: break-word;
                margin: 0;
                font-family: inherit;
            }
        </style>
    </head>
    <body>
        <div class="header">
            <div class="title">${escapeHtml(providerLabel)}</div>
            <div class="subtitle">${escapeHtml(copyLabel)}</div>
        </div>
        <div class="divider"></div>
        <pre>${escapeHtml(voucherText)}</pre>
        <script>
            window.onload = function () {
                setTimeout(() => window.print(), 300);
            };
        </script>
    </body>
    </html>
`;

const printGatewayVoucherInternal = async (
    config: BusinessConfig,
    params: {
        providerLabel: string;
        copyLabel: string;
        voucherText: string;
        referenceId: string;
        terminalId?: string;
    }
): Promise<boolean> => {
    const normalizedText = normalizeVoucherText(params.voucherText);
    if (!normalizedText) return false;

    const silentHtml = buildGatewayVoucherHtml(params.providerLabel, params.copyLabel, normalizedText).replace(
        /<script>[\s\S]*?window\.onload[\s\S]*?<\/script>/,
        ''
    );
    const escPosBase64 = buildEscPosVoucherPayload(params.providerLabel, params.copyLabel, normalizedText);

    let printedSilently = false;

    if (escPosBase64) {
        printedSilently = await PrintRouterService.routeAndPrintEscPos({
            config,
            escPosBase64,
            role: 'TICKET',
            terminalId: params.terminalId,
            jobType: 'PAYMENT_VOUCHER',
            referenceId: params.referenceId,
        });
    }

    if (printedSilently) return true;

    if (!shouldSuppressBrowserPrintFallback()) {
        printedSilently = await PrintRouterService.routeAndPrintHtml({
            config,
            html: silentHtml,
            role: 'TICKET',
            terminalId: params.terminalId,
            jobType: 'PAYMENT_VOUCHER',
            referenceId: params.referenceId,
        });
    }

    if (printedSilently) return true;

    if (shouldSuppressBrowserPrintFallback()) {
        console.warn('Silent native voucher print failed; browser print fallback suppressed.');
        return false;
    }

    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (printWindow) {
        printWindow.document.write(buildGatewayVoucherHtml(params.providerLabel, params.copyLabel, normalizedText));
        printWindow.document.close();
        notifyBrowserPrint();
        return true;
    }

    throw new PrintOutputError('POPUP_BLOCKED');
};

export const printGatewayReceipt = async (
    config: BusinessConfig,
    params: {
        providerLabel: string;
        copyLabel: string;
        voucherText: string;
        referenceId: string;
        terminalId?: string;
    }
): Promise<boolean> => printGatewayVoucher(config, params);

const printTicketInternal = async (transaction: Transaction, config: BusinessConfig): Promise<boolean> => {
    const { companyInfo, currencySymbol, receiptConfig, currencies } = config;
    const users = ((await dbAdapter.getCollection('users')) || []) as any[];
    const salesUsers = getTerminalSnapshotSellers(config, transaction.terminalId);
    const dateStr = new Date(transaction.date).toLocaleDateString();
    const timeStr = new Date(transaction.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const terminalConfig = config.terminals?.find(t => t.id === transaction.terminalId)?.config;

    // Calculate totals and savings
    let lineDiscountTotal = 0;
    const isTaxIncluded = transaction.isTaxIncluded || false;

    transaction.items.forEach(item => {
        const originalPrice = item.originalPrice || item.price;
        lineDiscountTotal += Math.max(0, (originalPrice - item.price) * item.quantity);
    });

    const discountTotal = Math.max(0, Number(transaction.discountAmount || 0));

    const fiscalSummary = calculateTransactionFiscalSummary(transaction, config, { terminalConfig });
    const subtotal = fiscalSummary.subtotal;
    const taxTotal = fiscalSummary.taxTotal;
    const finalTotal = fiscalSummary.total;
    const savings = lineDiscountTotal + discountTotal;
    const redeemedCouponCodes = resolveReceiptCouponCodes(transaction);

    // NCF Type Label Map
    const ncfTypeLabels: Record<string, string> = {
        'B01': 'FACTURA DE CRÉDITO FISCAL',
        'B02': 'FACTURA DE CONSUMO',
        'B04': 'NOTA DE CRÉDITO',
        'B14': 'REGÍMENES ESPECIALES',
        'B15': 'GUBERNAMENTAL'
    };
    const comprobanteTypeLabels: Record<string, string> = {
        'B01': 'Crédito Fiscal',
        'B02': 'Consumidor Final',
        'B04': 'Nota de Crédito',
        'B14': 'Regímenes Especiales',
        'B15': 'Gubernamental'
    };

    const isCreditNote = transaction.ncfType === 'B04' || transaction.documentType === 'REFUND';
    const documentTitle = isCreditNote
        ? 'NOTA DE CRÉDITO'
        : transaction.ncfType ? (ncfTypeLabels[transaction.ncfType] || 'FACTURA DE VENTA') : 'TICKET DE VENTA';
    const globalDiscountLabel = resolveGlobalDiscountLabel({
        discountAmount: discountTotal,
        subtotalBeforeDiscount: subtotal,
        discountType: transaction.discountType,
        discountValue: transaction.discountValue,
        baseLabel: Number(transaction.loyaltyDiscountAmount || 0) > 0 ? 'DESCUENTO EGO CASH' : 'DESCUENTO TOTAL',
    });
    const copies = resolveConfiguredPrintCopies(config, resolveTransactionPrintKind(transaction));
    const qrPayload = String(transaction.displayId || transaction.id || '').trim();

    // Foreign Currency Calculation
    const foreignCurrenciesHtml = receiptConfig?.showForeignCurrencyTotals && currencies ? currencies
        .filter(c => !c.isBase && c.isEnabled)
        .map(c => {
            const converted = finalTotal / c.rate;
            return `<div class="meta-row" style="font-size: 11px; font-weight: bold;">${c.code}: ${c.symbol}${converted.toFixed(2)}</div>`;
        }).join('') : '';

    // Generate HTML content for the receipt
    const receiptHtml = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Ticket #${transaction.displayId || transaction.id}</title>
            <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
            <style>
                @page { size: 80mm auto; margin: 0; }
                body {
                    font-family: 'Courier New', Courier, monospace;
                    width: 72mm;
                    margin: 0 auto;
                    padding: 4mm;
                    font-size: 14px;
                    line-height: 1.2;
                    color: #000;
                    background: #fff;
                }
                .text-center { text-align: center; }
                .text-right { text-align: right; }
                .text-left { text-align: left; }
                .font-bold { font-weight: 700; }
                .font-black { font-weight: 900; }
                
                .header-logo {
                    display: block;
                    margin: 0 auto 5px auto;
                    max-width: 100%;
                    height: auto;
                    object-fit: contain;
                    filter: grayscale(100%) contrast(150%);
                }
                
                .company-name { font-size: 18px; font-weight: 900; margin-bottom: 2px; text-transform: uppercase; }
                .company-info { font-size: 12px; color: #000; }
                
                .divider { border-top: 1px dashed #000; margin: 8px 0; }
                .divider-solid { border-top: 2px solid #000; margin: 8px 0; }
                
                .doc-title { font-size: 16px; font-weight: 900; text-transform: uppercase; margin-bottom: 2px; }
                .ncf-row { font-size: 14px; font-weight: 700; margin-bottom: 2px; }
                .meta-row { font-size: 12px; color: #000; }

                .items-table { width: 100%; border-collapse: collapse; margin-top: 5px; }
                .items-table th { text-align: left; font-size: 12px; border-bottom: 1px solid #000; padding-bottom: 2px; }
                .items-table td { padding: 4px 0; vertical-align: top; border-bottom: none; }
                
                .item-name { font-weight: 700; font-size: 14px; display: block; }
                .item-meta { font-size: 12px; color: #000; display: block; line-height: 1.1; margin-left: 5px; }
                .item-price { text-align: right; font-weight: 700; font-size: 14px; white-space: nowrap; }

                .totals-section { margin-top: 5px; }
                .total-row { display: flex; justify-content: space-between; margin-bottom: 2px; font-size: 14px; }
                .total-final { font-size: 20px; font-weight: 900; margin-top: 5px; border-top: 2px solid #000; padding-top: 5px; }
                
                .savings-box {
                    border: 2px solid #000;
                    padding: 5px;
                    margin: 10px 0;
                    text-align: center;
                    font-weight: 700;
                    font-size: 14px;
                }
                
                .footer { margin-top: 15px; text-align: center; font-size: 11px; }
                
                #qrcode {
                    width: 80px;
                    height: 80px;
                    margin: 10px auto;
                }
                #qrcode img { margin: 0 auto; }
                .order-number-qr {
                    text-align: center;
                    font-size: 24px;
                    line-height: 1.05;
                    font-weight: 900;
                    margin: 14px 0;
                    letter-spacing: 0;
                }
            </style>
        </head>
        <body>
            <div class="text-center">
                ${receiptConfig?.logo ? `<img src="${receiptConfig.logo}" class="header-logo" alt="Logo" />` : ''}
                <div class="company-name">${companyInfo.name}</div>
                <div class="company-info">
                    <div>RNC: ${companyInfo.rnc}</div>
                    <div>${companyInfo.address}</div>
                    <div>TEL: ${companyInfo.phone}</div>
                </div>
            </div>

            <div class="divider"></div>
            
            <div class="text-center">
                <div class="doc-title">${documentTitle}</div>
                <div style="display: flex; justify-content: space-between; margin-top: 5px;">
                    <div class="meta-row" style="font-weight: bold;">Ticket: ${transaction.displayId || transaction.id}</div>
                    <div class="meta-row">${dateStr} ${timeStr}</div>
                </div>
                ${receiptConfig?.showOrderNumber && transaction.orderNumber && !receiptConfig?.showQr ? `<div class="meta-row" style="font-weight: bold; margin-top: 3px;">No. Orden: ${transaction.orderNumber}</div>` : ''}
                ${transaction.tableDisplayLabel ? `<div class="meta-row" style="font-weight: bold;">Mesa/Sala: ${transaction.tableDisplayLabel}</div>` : ''}
                ${transaction.serviceType ? `<div class="meta-row" style="font-weight: bold;">Tipo de servicio: ${transaction.serviceType === 'TAKEOUT' ? 'Para llevar' : transaction.serviceType === 'DELIVERY' ? 'Delivery' : 'Consumo en mesa'}</div>` : ''}
            </div>

            <div class="divider"></div>

            ${(() => {
            const snapshot = transaction.customerSnapshot;
            const name = snapshot?.name || transaction.customerName || 'Cliente Mostrador';
            const cleanName = (name === 'null' || !name) ? 'Cliente Mostrador' : name;

            let html = `<div class="text-left" style="margin-bottom: 5px;">
                    <div style="font-weight: bold;">Cliente: ${cleanName}</div>`;

            if (snapshot && cleanName !== 'Cliente Mostrador') {
                if (snapshot.taxId) html += `<div class="meta-row">RNC/Ced: ${snapshot.taxId}</div>`;
                if (snapshot.address) html += `<div class="meta-row">Dir: ${snapshot.address}</div>`;
                if (snapshot.phone) html += `<div class="meta-row">Tel: ${snapshot.phone}</div>`;
                if (snapshot.email) html += `<div class="meta-row">Email: ${snapshot.email}</div>`;
            }

            html += `</div>`;
            return html;
        })()}

            <div class="divider"></div>

            <table class="items-table">
                <tbody>
                    ${transaction.items.map(item => {
            const lineVal = item.price * item.quantity;
            const itemTaxBreakdown = consolidateTaxBreakdownForDisplay(calculateTaxBreakdownFromItems([item], config, {
                isTaxIncluded,
                terminalConfig,
                absoluteLineValues: true,
            }), config.taxes);
            const iTax = Math.abs(itemTaxBreakdown.reduce((sum, tax) => sum + Number(tax.amount || 0), 0));
            const taxLineHtml = itemTaxBreakdown.length > 0
                ? `<br/>${itemTaxBreakdown.map(tax => `${formatTaxLineLabel(tax)}: ${currencySymbol}${Number(tax.amount || 0).toFixed(2)}`).join('<br/>')}`
                : '';
            const lineDiscount = resolveLineDiscountPresentation(item);
            const variantText = formatReceiptVariant(item.variantInfo, receiptConfig?.showVariantLabels);
            const modifiers = receiptModifiersWithoutVariant(item.modifiers, item.variantInfo);

            const trackingHtml = [];
            if (item.trackingData && item.trackingData.length > 0) {
                if (receiptConfig?.showSerialNumbers) {
                    const serials = item.trackingData.filter(t => t.type === 'SERIE' || t.type === 'SERIAL').map(t => t.trackingCode);
                    if (serials.length > 0) {
                        trackingHtml.push(`No. Serie: ${serials.join(', ')}`);
                    }
                }
                if (receiptConfig?.showLotNumbers) {
                    const lots = item.trackingData.filter(t => t.type === 'LOTE' || t.type === 'LOT').map(t => t.trackingCode);
                    if (lots.length > 0) {
                        trackingHtml.push(`Lote: ${lots.join(', ')}`);
                    }
                }
            }
            const hasTrackingHtml = trackingHtml.length > 0;
            let sellerNameHtml = '';
            if (item.salespersonId) {
                const sellerName = resolveTerminalSellerName(item.salespersonId, config, transaction.terminalId, users) || 'Vendedor';
                sellerNameHtml = `<br/>Vendedor: ${sellerName}`;
            }

            return `
                        <tr>
                            <td style="width: 70%;">
                                <span class="item-name">${item.name}</span>
                                <span class="item-meta">
                                    ${item.quantity} x ${currencySymbol}${(lineDiscount.hasDiscount ? lineDiscount.originalUnitPrice : lineDiscount.finalUnitPrice).toFixed(2)}
                                    ${lineDiscount.hasDiscount ? `<br/><strong>Descuento artículo (${lineDiscount.discountPercentageLabel}): -${currencySymbol}${lineDiscount.discountAmount.toFixed(2)}</strong>` : ''}
                                    ${lineDiscount.hasDiscount ? `<br/><strong>Precio final: ${currencySymbol}${lineDiscount.finalLineTotal.toFixed(2)}</strong>` : ''}
                                    ${variantText ? `<br/>${escapeHtml(variantText)}` : ''}
                                    ${modifiers.length ? `<br/>Op: ${escapeHtml(modifiers.join(', '))}` : ''}
                                    ${taxLineHtml || `<br/>Impuestos: ${currencySymbol}${iTax.toFixed(2)}`}
                                    ${sellerNameHtml}
                                    ${hasTrackingHtml ? `<br/>${trackingHtml.join('<br/>')}` : ''}
                                </span>
                            </td>
                            <td class="item-price">
                                ${currencySymbol}${lineVal.toFixed(2)}
                            </td>
                        </tr>
                    `}).join('')}
                </tbody>
            </table>

            <div class="divider"></div>

            <div class="totals-section">
                <div class="total-row">
                    <span>SUBTOTAL</span>
                    <span>${currencySymbol}${(subtotal || 0).toFixed(2)}</span>
                </div>
                ${discountTotal > 0 ? `
                <div class="total-row">
                    <span>${globalDiscountLabel}</span>
                    <span>-${currencySymbol}${(discountTotal || 0).toFixed(2)}</span>
                </div>` : ''}
                <div class="total-row">
                    <span>TOTAL IMPUESTOS</span>
                    <span>${currencySymbol}${(taxTotal || 0).toFixed(2)}</span>
                </div>
                
                <div class="total-row total-final">
                    <span>TOTAL</span>
                    <span>${currencySymbol}${(finalTotal || 0).toFixed(2)}</span>
                </div>
                
                ${foreignCurrenciesHtml ? `
                <div class="currency-section">
                    ${foreignCurrenciesHtml}
                </div>
                ` : ''}
            </div>

            ${receiptConfig?.showSavings && savings > 0 ? `
            <div class="savings-box">
                <div>¡USTED HA AHORRADO!</div>
                <div style="font-size: 16px;">${currencySymbol}${savings.toFixed(2)}</div>
            </div>
            ` : ''}

            ${(() => {
            const payments = transaction.payments || [];
            const baseCurrencyCode = config.currencies?.find(currency => currency.isBase)?.code || 'DOP';
            const settlementSummary = buildPaymentSettlementSummary(payments as any, finalTotal || transaction.total || 0, baseCurrencyCode);
            const paymentPresentation = buildPaymentReceiptPresentation(settlementSummary, config, baseCurrencyCode, currencySymbol);
            const paymentById = new Map(payments.map((payment: any) => [payment.id, payment]));

            if (payments.length === 0) return '';

            return `
                <div class="divider"></div>
                <div class="totals-section">
                    <div style="font-weight: bold; margin-bottom: 4px; font-size: 10px;">${paymentPresentation.heading}</div>
                    ${paymentPresentation.groups.map(group => {
            const p: any = paymentById.get(group.paymentId) || {};
            const showAzulRefs = p.gatewayProvider === 'AZUL' || p.gatewayAuthorizationCode || p.gatewayReference;
            const azulLines = showAzulRefs
               ? [
                  p.gatewayAuthorizationCode ? `<div class="meta-row" style="font-size: 11px;">AUT No.: ${p.gatewayAuthorizationCode}</div>` : '',
                  p.gatewayReference ? `<div class="meta-row" style="font-size: 11px;">Ref No.: ${p.gatewayReference}</div>` : '',
               ].join('')
               : '';
            return `
                    ${group.rows.map(row => `
                    <div class="total-row">
                        <span>${row.label}</span>
                        <span>${row.value}</span>
                    </div>`).join('')}
                    ${azulLines}
                    `;
         }).join('')}
                    ${paymentPresentation.change ? `
                    <div class="total-row" style="margin-top: 4px; font-weight: bold;">
                        <span>${paymentPresentation.change.label}</span>
                        <span>${paymentPresentation.change.value}</span>
                    </div>
                    ` : ''}
                    ${redeemedCouponCodes.map(code => `
                    <div class="meta-row" style="margin-top: 6px; font-size: 11px; font-weight: bold;">
                        DESCUENTO POR CUPÓN: ${escapeHtml(code)}
                    </div>
                    `).join('')}
                </div>
                `;
        })()}

            <!-- SECCIÓN: FACTURA AFECTADA (ALINEADA A LA IZQUIERDA) -->
            ${isCreditNote ? `
                <div class="divider"></div>
                <div class="text-left" style="margin-top: 10px; font-size: 12px; line-height: 1.4;">
                    <span style="font-weight: bold; text-decoration: underline;">FACTURA AFECTADA:</span><br/>
                    ${(transaction.affectedInvoiceNumber || transaction.originalTransactionId) ? `
                        <span>No. ${transaction.affectedInvoiceNumber || transaction.originalTransactionId}</span><br/>
                    ` : ''}
                    ${transaction.affectedNCF ? `
                        <span>NCF: ${transaction.affectedNCF}</span>
                    ` : ''}
                    ${!(transaction.affectedInvoiceNumber || transaction.affectedNCF || transaction.originalTransactionId) ? `
                        <span style="font-style: italic; color: #666;">Sin referencia disponible</span>
                    ` : ''}
                </div>
            ` : ''}

            <div class="footer">
                ${receiptConfig?.footerMessage ? `<div style="margin-bottom: 8px;">${receiptConfig.footerMessage}</div>` : ''}
                <div>¡Gracias por su compra!</div>
                <div>Vuelva pronto.</div>
                
                ${receiptConfig?.showQr ? `
                <div class="divider"></div>
                <div style="text-align: left; margin: 6px 0;">
                    ${transaction.ncfType ? `<div style="font-weight: bold; font-size: 12px;">${comprobanteTypeLabels[transaction.ncfType] || transaction.ncfType}</div>` : ''}
                    ${transaction.ncf ? `<div class="ncf-row" style="margin-top: 2px; text-align: left;">${transaction.ncf}</div>` : ''}
                </div>
                <div class="divider"></div>
                <div id="qrcode"></div>
                ${receiptConfig?.showOrderNumber && transaction.orderNumber ? `<div class="order-number-qr">NO. ORDEN<br/>${transaction.orderNumber}</div>` : ''}
                <div style="font-weight: bold; font-size: 9px; margin-top: 12px;">ESCANEA ESTE TICKET PARA DEVOLUCIONES Y CUPONES</div>
                ` : ''}
            </div>
            
            <script>
                window.onload = function() {
                    ${receiptConfig?.showQr ? `
                    try {
                        new QRCode(document.getElementById("qrcode"), {
                            text: "${qrPayload}",
                            width: 100,
                            height: 100,
                            colorDark : "#000000",
                            colorLight : "#ffffff",
                            correctLevel : QRCode.CorrectLevel.H
                        });
                    } catch (e) {
                        console.error("QR Code generation failed", e);
                        document.getElementById("qrcode").innerHTML = "QR ERROR";
                    }
                    ` : ''}
                    
                    setTimeout(() => {
                        window.print();
                    }, 500);
                }
            </script>
        </body>
        </html>
    `;

    const silentHtml = receiptHtml.replace(
        /<script>[\s\S]*?window\.onload[\s\S]*?<\/script>/,
        ''
    );

    const escPosBase64 = buildEscPosTicketPayload(transaction, config, salesUsers.length > 0 ? salesUsers : users);
    let printedSilently = false;

    if (escPosBase64) {
        printedSilently = await PrintRouterService.routeAndPrintEscPos({
            config,
            escPosBase64,
            role: 'TICKET',
            terminalId: transaction.terminalId,
            jobType: 'TICKET',
            referenceId: transaction.id,
            copies,
        });
    }

    if (printedSilently) return true;

    if (!shouldSuppressBrowserPrintFallback()) {
        printedSilently = await PrintRouterService.routeAndPrintHtml({
            config,
            html: silentHtml,
            role: 'TICKET',
            terminalId: transaction.terminalId,
            jobType: 'TICKET',
            referenceId: transaction.id,
            copies,
        });
    }

    if (printedSilently) return true;

    if (shouldSuppressBrowserPrintFallback()) {
        console.warn('Silent native ticket print failed; browser print fallback suppressed.');
        return false;
    }

    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (printWindow) {
        printWindow.document.write(receiptHtml);
        printWindow.document.close();
        notifyBrowserPrint();
        return true;
    } else {
        throw new PrintOutputError('POPUP_BLOCKED');
    }
    return false;
};

export const printIntegratedPaymentArtifacts = async (
    transaction: Transaction,
    config: BusinessConfig
): Promise<{ ticketPrinted: boolean; voucherCopiesPrinted: number; voucherCopiesFailed: string[] }> => {
    const payments = (transaction.payments || []) as Array<Record<string, any>>;
    const gatewayPayments = payments.filter(payment =>
        payment?.gatewayProvider && (payment?.gatewayReceiptMerchant || payment?.gatewayReceiptClient)
    );

    let voucherCopiesPrinted = 0;
    const voucherCopiesFailed: string[] = [];

    for (let index = 0; index < gatewayPayments.length; index += 1) {
        const payment = gatewayPayments[index];
        const providerLabel = String(payment.gatewayProvider || 'Procesador');

        if (payment.gatewayReceiptMerchant) {
            const printed = await printGatewayVoucher(config, {
                providerLabel,
                copyLabel: 'Copia Comercio',
                voucherText: payment.gatewayReceiptMerchant,
                referenceId: `${transaction.id}-merchant-voucher-${index + 1}`,
                terminalId: transaction.terminalId,
            });
            if (printed) {
                voucherCopiesPrinted += 1;
            } else {
                voucherCopiesFailed.push(`${providerLabel} comercio`);
            }
            await delay(150);
        }

        if (payment.gatewayReceiptClient) {
            const printed = await printGatewayVoucher(config, {
                providerLabel,
                copyLabel: 'Copia Cliente',
                voucherText: payment.gatewayReceiptClient,
                referenceId: `${transaction.id}-client-voucher-${index + 1}`,
                terminalId: transaction.terminalId,
            });
            if (printed) {
                voucherCopiesPrinted += 1;
            } else {
                voucherCopiesFailed.push(`${providerLabel} cliente`);
            }
            await delay(150);
        }
    }

    const ticketPrinted = await printTicket(transaction, config);
    if (!ticketPrinted) {
        voucherCopiesFailed.push('ticket');
    }

    return {
        ticketPrinted,
        voucherCopiesPrinted,
        voucherCopiesFailed,
    };
};

const printReservationInternal = async (
    reservation: Reservation,
    config: BusinessConfig,
    requestedCopies?: number
): Promise<boolean> => {
    const { companyInfo, currencySymbol, receiptConfig } = config;
    const dateStr = new Date(reservation.createdAt).toLocaleDateString();
    const timeStr = new Date(reservation.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const deliveryStr = reservation.deliveryDate ? new Date(reservation.deliveryDate).toLocaleDateString() : 'No especificada';
    const expiryStr = new Date(reservation.expiryDate).toLocaleDateString();
    const copies = requestedCopies === undefined
        ? resolveConfiguredPrintCopies(config, 'other')
        : normalizePrintCopies(requestedCopies);
    const reservationAdvances = resolveReservationAdvances(reservation);
    const reservationCollected = sumReservationAdvances(reservationAdvances);

    const receiptHtml = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Reserva #${reservation.code}</title>
            <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
            <style>
                @page { size: 80mm auto; margin: 0; }
                body {
                    font-family: 'Courier New', Courier, monospace;
                    width: 72mm;
                    margin: 0 auto;
                    padding: 4mm;
                    font-size: 14px;
                    line-height: 1.2;
                    color: #000;
                    background: #fff;
                }
                .text-center { text-align: center; }
                .text-right { text-align: right; }
                .font-bold { font-weight: 700; }
                .font-black { font-weight: 900; }
                .company-name { font-size: 18px; font-weight: 900; margin-bottom: 2px; text-transform: uppercase; }
                .company-info { font-size: 12px; }
                .divider { border-top: 1px dashed #000; margin: 8px 0; }
                .doc-title { font-size: 16px; font-weight: 900; text-transform: uppercase; margin-bottom: 5px; }
                .meta-row { font-size: 12px; }
                .items-table { width: 100%; border-collapse: collapse; margin-top: 5px; }
                .items-table td { padding: 4px 0; vertical-align: top; }
                .item-name { font-weight: 700; display: block; }
                .item-meta { font-size: 12px; display: block; }
                .totals-section { margin-top: 10px; }
                .total-row { display: flex; justify-content: space-between; margin-bottom: 4px; }
                .total-final { font-size: 18px; font-weight: 900; border-top: 2px solid #000; padding-top: 5px; }
                #qrcode { width: 100px; height: 100px; margin: 10px auto; }
            </style>
        </head>
        <body>
            <div class="text-center">
                <div class="company-name">${companyInfo.name}</div>
                <div class="company-info">
                    <div>RNC: ${companyInfo.rnc}</div>
                    <div>${companyInfo.address}</div>
                    <div>TEL: ${companyInfo.phone}</div>
                </div>
            </div>

            <div class="divider"></div>
            
            <div class="text-center">
                <div class="doc-title">NOTA DE RESERVA</div>
                <div class="font-bold">Código: ${reservation.code}</div>
            </div>

            <div class="divider"></div>

            <div class="meta-row">
                <div><strong>Cliente:</strong> ${reservation.customerName}</div>
                <div><strong>Fecha Doc:</strong> ${dateStr} ${timeStr}</div>
                <div><strong>Fecha Entrega:</strong> ${deliveryStr}</div>
                <div><strong>Vence:</strong> ${expiryStr}</div>
            </div>

            <div class="divider"></div>

            <table class="items-table">
                <tbody>
                    ${reservation.items.map(item => `
                        <tr>
                            <td style="width: 70%;">
                                <span class="item-name">${item.name}</span>
                                <span class="item-meta">${item.quantity} x ${currencySymbol}${item.price.toFixed(2)}</span>
                            </td>
                            <td class="text-right font-bold">
                                ${currencySymbol}${(item.price * item.quantity).toFixed(2)}
                            </td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>

            <div class="divider"></div>

            <div class="totals-section">
                <div class="total-row">
                    <span>TOTAL RESERVA</span>
                    <span>${currencySymbol}${reservation.total.toFixed(2)}</span>
                </div>
                <div class="total-row">
                    <span>ABONO RECIBIDO</span>
                    <span>${currencySymbol}${reservationCollected.toFixed(2)}</span>
                </div>
                ${reservationAdvances.map((advance) => `
                    <div class="total-row" style="font-size: 12px; padding-left: 10px;">
                        <span>- ${formatAdvanceMethodLabel(advance).toUpperCase()}${advance.receiptNumber ? ` · RI ${advance.receiptNumber}` : ''}${advance.reference ? ` (${advance.reference})` : ''}</span>
                        <span>${currencySymbol}${Number(advance.amount).toFixed(2)}</span>
                    </div>
                `).join('')}
                <div class="total-row total-final">
                    <span>SALDO PENDIENTE</span>
                    <span>${currencySymbol}${(reservation.total - reservationCollected).toFixed(2)}</span>
                </div>
            </div>

            <div class="text-center" style="margin-top: 20px;">
                <div id="qrcode"></div>
                <div style="font-size: 10px; font-weight: bold; margin-top: 5px;">ESTE DOCUMENTO SE USA PARA RECUPERAR SU RESERVA</div>
            </div>

            <div class="text-center" style="margin-top: 15px; font-size: 11px;">
                ${receiptConfig?.footerMessage || '¡Gracias por su preferencia!'}
            </div>

            <script>
                window.onload = function() {
                    new QRCode(document.getElementById("qrcode"), {
                        text: "${reservation.qrPayload}",
                        width: 100,
                        height: 100
                    });
                    setTimeout(() => { window.print(); }, 500);
                }
            </script>
        </body>
        </html>
    `;

    const silentHtml = receiptHtml.replace(/<script>[\s\S]*?window\.onload[\s\S]*?<\/script>/, '');
    const escPosBase64 = buildEscPosReservationPayload(reservation, config);
    let printedSilently = false;

    if (escPosBase64) {
        printedSilently = await PrintRouterService.routeAndPrintEscPos({
            config,
            escPosBase64,
            role: 'TICKET',
            terminalId: reservation.terminalId,
            jobType: 'TICKET',
            referenceId: reservation.id,
            copies,
        });
    }

    if (printedSilently) return true;

    if (!shouldSuppressBrowserPrintFallback()) {
        printedSilently = await PrintRouterService.routeAndPrintHtml({
            config,
            html: silentHtml,
            role: 'TICKET',
            jobType: 'TICKET',
            referenceId: reservation.id,
            copies,
        });
    }

    if (printedSilently) return true;

    if (shouldSuppressBrowserPrintFallback()) {
        console.warn('Silent native reservation print failed; browser print fallback suppressed.');
        return false;
    }

    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (printWindow) {
        printWindow.document.write(receiptHtml);
        printWindow.document.close();
        notifyBrowserPrint();
        return true;
    }

    throw new PrintOutputError('POPUP_BLOCKED');
};

const printPrecuentaInternal = async (
    config: BusinessConfig,
    params: {
        items: CartItem[];
        subtotal: number;
        discountTotal: number;
        discountType?: 'PERCENT' | 'FIXED';
        discountValue?: number;
        /** Parte del descuento que corresponde al canje EGO CASH. */
        loyaltyDiscountAmount?: number;
        taxTotal: number;
        finalTotal: number;
        table?: Table | null;
        customerName?: string;
        terminalId?: string;
        orderNumber?: string;
        tableDisplayLabel?: string;
    }
): Promise<boolean> => {
    const copies = resolveConfiguredPrintCopies(config, 'other');
    const { companyInfo, currencySymbol } = config;
    const dateStr = new Date().toLocaleDateString();
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const discountLabel = resolveGlobalDiscountLabel({
        discountAmount: params.discountTotal,
        subtotalBeforeDiscount: params.subtotal,
        discountType: params.discountType,
        discountValue: params.discountValue,
        baseLabel: Number(params.loyaltyDiscountAmount || 0) > 0 ? 'DESCUENTO EGO CASH' : 'DESCUENTO',
    });

    const receiptHtml = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Subtotal</title>
            <style>
                @page { size: 80mm auto; margin: 0; }
                body {
                    font-family: 'Courier New', Courier, monospace;
                    width: 72mm;
                    margin: 0 auto;
                    padding: 4mm;
                    font-size: 14px;
                    line-height: 1.2;
                    color: #000;
                    background: #fff;
                }
                .text-center { text-align: center; }
                .text-right { text-align: right; }
                .font-bold { font-weight: 700; }
                .font-black { font-weight: 900; }
                .company-name { font-size: 18px; font-weight: 900; margin-bottom: 2px; text-transform: uppercase; }
                .company-info { font-size: 12px; }
                .divider { border-top: 1px dashed #000; margin: 8px 0; }
                .doc-title { font-size: 16px; font-weight: 900; text-transform: uppercase; margin-bottom: 5px; }
                .warning-title { font-size: 12px; font-weight: bold; background: #000; color: #fff; padding: 3px; display: inline-block; margin-bottom: 5px; }
                .meta-row { font-size: 12px; }
                .items-table { width: 100%; border-collapse: collapse; margin-top: 5px; }
                .items-table td { padding: 4px 0; vertical-align: top; }
                .item-name { font-weight: 700; display: block; }
                .item-meta { font-size: 12px; display: block; margin-left: 5px; }
                .totals-section { margin-top: 10px; }
                .total-row { display: flex; justify-content: space-between; margin-bottom: 4px; }
                .total-final { font-size: 18px; font-weight: 900; border-top: 2px solid #000; padding-top: 5px; }
            </style>
        </head>
        <body>
            <div class="text-center">
                <div class="company-name">${companyInfo.name}</div>
                <div class="company-info">
                    <div>RNC: ${companyInfo.rnc}</div>
                    <div>${companyInfo.address}</div>
                    <div>TEL: ${companyInfo.phone}</div>
                </div>
            </div>

            <div class="divider"></div>
            
            <div class="text-center">
                <div class="warning-title">NO VÁLIDO COMO FACTURA FISCAL</div>
                <div class="doc-title">SUBTOTAL</div>
            </div>

            <div class="divider"></div>

            <div class="meta-row">
                ${params.table ? `<div><strong>Mesa:</strong> ${params.tableDisplayLabel || params.table.name || params.table.nombre}</div>` : ''}
                ${params.orderNumber ? `<div><strong>No. Orden:</strong> ${params.orderNumber}</div>` : ''}
                ${params.customerName ? `<div><strong>Cliente:</strong> ${params.customerName}</div>` : ''}
                <div><strong>Fecha:</strong> ${dateStr} ${timeStr}</div>
            </div>

            <div class="divider"></div>

            <table class="items-table">
                <tbody>
                    ${params.items.map(item => `
                        <tr>
                            <td style="width: 70%;">
                                <span class="item-name">${item.name}</span>
                                <span class="item-meta">
                                    ${item.quantity} x ${currencySymbol}${item.price.toFixed(2)}
                                    ${item.modifiers && item.modifiers.length > 0 ? `<br/>Op: ${item.modifiers.join(', ')}` : ''}
                                </span>
                            </td>
                            <td class="text-right font-bold">
                                ${currencySymbol}${(item.price * item.quantity).toFixed(2)}
                            </td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>

            <div class="divider"></div>

            <div class="totals-section">
                <div class="total-row font-bold">
                    <span>SUBTOTAL</span>
                    <span>${currencySymbol}${params.subtotal.toFixed(2)}</span>
                </div>
                ${params.discountTotal > 0 ? `
                <div class="total-row">
                    <span>${discountLabel}</span>
                    <span>-${currencySymbol}${params.discountTotal.toFixed(2)}</span>
                </div>` : ''}
                <div class="total-row">
                    <span>IMPUESTOS</span>
                    <span>${currencySymbol}${params.taxTotal.toFixed(2)}</span>
                </div>
                
                <div class="total-row total-final">
                    <span>TOTAL A PAGAR</span>
                    <span>${currencySymbol}${params.finalTotal.toFixed(2)}</span>
                </div>
            </div>

            <div class="text-center" style="margin-top: 20px; font-size: 11px; margin-bottom: 20px;">
                Verifique su consumo antes de emitir la factura.
                <br/><br/>
                Propina Legal no incluida.
            </div>

            <script>
                window.onload = function() {
                    setTimeout(() => { window.print(); }, 500);
                }
            </script>
        </body>
        </html>
    `;

    const silentHtml = receiptHtml.replace(/<script>[\s\S]*?window\.onload[\s\S]*?<\/script>/, '');
    let printedSilently = false;
    const escPosBase64 = buildEscPosSubtotalPayload(config, params);

    if (escPosBase64) {
        printedSilently = await PrintRouterService.routeAndPrintEscPos({
            config,
            escPosBase64,
            role: 'TICKET',
            terminalId: params.terminalId,
            jobType: 'SUBTOTAL',
            referenceId: `SUBTOTAL-${Date.now()}`,
            copies,
        });
    }

    if (printedSilently) return true;

    printedSilently = await PrintRouterService.routeAndPrintHtml({
        config,
        html: silentHtml,
        role: 'TICKET',
        terminalId: params.terminalId,
        jobType: 'SUBTOTAL',
        referenceId: `SUBTOTAL-${Date.now()}`,
        copies,
    });

    if (printedSilently) return true;

    if (shouldSuppressBrowserPrintFallback()) {
        console.warn('Silent native precuenta print failed; fallback suppressed.');
        return false;
    }

    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (printWindow) {
        printWindow.document.write(receiptHtml);
        printWindow.document.close();
        notifyBrowserPrint();
        return true;
    }

    throw new PrintOutputError('POPUP_BLOCKED');
};

const printComandaInternal = async (
    config: BusinessConfig,
    data: {
        items: CartItem[];
        table?: Table;
        orderNumber?: string;
        customerName?: string;
        areaTitle?: string;
        productionAreaId?: string;
        printerId?: string;
    }
): Promise<boolean> => {
    const { items, table, orderNumber, customerName, areaTitle, productionAreaId, printerId } = data;
    const copies = resolveConfiguredPrintCopies(config, 'kitchenOrder');
    const tableLabel = (table as any)?.tableDisplayLabel || (table as any)?.displayLabel || table?.name || table?.nombre;
    const padClock = (value: number) => String(value).padStart(2, '0');
    const formatClock = (date: Date) => `${padClock(date.getHours())}:${padClock(date.getMinutes())}`;
    const formatDate = (date: Date) => `${padClock(date.getDate())}/${padClock(date.getMonth() + 1)}/${date.getFullYear()}`;
    const printedAt = new Date();
    const dateStr = formatDate(printedAt);
    const timeStr = formatClock(printedAt);
    const resolveEntryTime = (item: CartItem) => {
        const parsed = new Date(String(item.createdAt || (item as any).created_at || (item as any).addedAt || ''));
        return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    };
    const kitchenItems = [...items]
        .filter(item => Number(item.quantity || 0) > 0)
        .sort((left, right) => resolveEntryTime(left).getTime() - resolveEntryTime(right).getTime());

    const receiptHtml = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Comanda - Cocina</title>
            <style>
                @page { size: 80mm auto; margin: 0; }
                body {
                    font-family: 'Courier New', Courier, monospace;
                    width: 72mm;
                    margin: 0 auto;
                    padding: 4mm;
                    font-size: 16px;
                    line-height: 1.1;
                    color: #000;
                    background: #fff;
                }
                .text-center { text-align: center; }
                .font-bold { font-weight: 700; }
                .font-black { font-weight: 900; }
                .divider { border-top: 2px solid #000; margin: 8px 0; }
                .doc-title { font-size: 24px; font-weight: 900; text-transform: uppercase; margin-bottom: 5px; border: 3px solid #000; padding: 7px 5px; }
                .area-title { font-size: 16px; font-weight: 900; text-transform: uppercase; margin-bottom: 8px; }
                .meta-row { font-size: 14px; margin-bottom: 5px; }
                .items-table { width: 100%; border-collapse: collapse; margin-top: 5px; }
                .items-table td { padding: 10px 0; vertical-align: top; border-bottom: 2px dashed #000; }
                .qty-cell { font-size: 26px; font-weight: 900; width: 46px; text-align: center; border: 2px solid #000; }
                .item-name { font-size: 18px; font-weight: 900; display: block; margin-left: 10px; }
                .item-time { font-size: 12px; display: block; margin: 3px 0 3px 10px; font-weight: 700; }
                .item-meta { font-size: 13px; display: block; margin-left: 10px; background: #f0f0f0; padding: 3px; }
                .footer { margin-top: 20px; font-size: 12px; }
            </style>
        </head>
        <body>
            <div class="text-center">
                <div class="doc-title">COMANDA - COCINA</div>
                ${areaTitle ? `<div class="area-title">${areaTitle}</div>` : ''}
            </div>

            <div class="meta-row text-center">
                ${table ? `<div style="font-size: 24px; font-weight: 900;">MESA: ${tableLabel}</div>` : ''}
                ${orderNumber ? `<div style="font-size: 20px; font-weight: 900;">ORDEN: #${orderNumber}</div>` : ''}
                <div>Impreso: ${dateStr} ${timeStr}</div>
                ${customerName ? `<div>Cliente: ${customerName}</div>` : ''}
            </div>

            <div class="divider"></div>

            <table class="items-table">
                <tbody>
                    ${kitchenItems.map(item => `
                        <tr>
                            <td class="qty-cell">${item.quantity}</td>
                            <td>
                                <span class="item-name">${item.name}</span>
                                <span class="item-time">Digitado: ${formatClock(resolveEntryTime(item))}</span>
                                ${item.modifiers && item.modifiers.length > 0 ? item.modifiers.map(modifier => `<span class="item-meta">* ${modifier}</span>`).join('') : ''}
                                ${item.note ? `<span class="item-meta">NOTA: ${item.note}</span>` : ''}
                            </td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>

            <div class="divider"></div>
            
            <div class="footer text-center">
                Impreso en Terminal: POS
            </div>

            <script>
                window.onload = function() {
                    setTimeout(() => { window.print(); }, 500);
                }
            </script>
        </body>
        </html>
    `;

    const silentHtml = receiptHtml.replace(/<script>[\s\S]*?window\.onload[\s\S]*?<\/script>/, '');
    let printedSilently = false;
    const escPosBase64 = buildEscPosComandaPayload({
        items: kitchenItems,
        table,
        orderNumber,
        customerName,
        areaTitle,
    });

    if (escPosBase64) {
        printedSilently = await PrintRouterService.routeAndPrintEscPos({
            config,
            escPosBase64,
            role: 'KITCHEN',
            jobType: 'TICKET',
            referenceId: `COMANDA-${Date.now()}`,
            copies,
            preferredPrinterId: printerId || productionAreaId
        });
    }

    if (!printedSilently) {
        printedSilently = await PrintRouterService.routeAndPrintHtml({
            config,
            html: silentHtml,
            role: 'KITCHEN',
            jobType: 'TICKET',
            referenceId: `COMANDA-${Date.now()}`,
            copies,
            preferredPrinterId: printerId || productionAreaId
        });
    }

    if (printedSilently) return true;

    if (shouldSuppressBrowserPrintFallback()) {
        console.warn('Silent native kitchen print failed; fallback suppressed.');
        return false;
    }

    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (printWindow) {
        printWindow.document.write(receiptHtml);
        printWindow.document.close();
        notifyBrowserPrint();
        return true;
    }

    throw new PrintOutputError('POPUP_BLOCKED');
};

// Shared feedback also covers callers that do not inspect the boolean result.
const printGatewayVoucher = (...args: Parameters<typeof printGatewayVoucherInternal>) =>
    runPrintTask(`voucher:${args[1].referenceId}:${args[1].copyLabel}`, `Voucher ${args[1].copyLabel}`, () => printGatewayVoucherInternal(...args));
export const printTicket = (...args: Parameters<typeof printTicketInternal>) => {
    const transaction = args[0];
    return trackCheckoutPrint({transactionId:transaction.id,displayId:transaction.displayId,items:transaction.items,total:transaction.total,reason:'TICKET'},
        ()=>runPrintTask(`ticket:${transaction.id}`, 'Ticket', () => printTicketInternal(...args)));
};
export const printReservation = (...args: Parameters<typeof printReservationInternal>) =>
    runPrintTask(`reservation:${args[0].id}`, 'Reserva', () => printReservationInternal(...args));
export const printPrecuenta = (...args: Parameters<typeof printPrecuentaInternal>) =>
    trackCheckoutPrint({items:args[1].items,total:args[1].finalTotal,tableId:args[1].table?.id,reason:'PRECUENTA'}, ()=>runPrintTask(`precuenta:${JSON.stringify(args[1])}`, 'Precuenta', () => printPrecuentaInternal(...args)));
export const printComanda = (...args: Parameters<typeof printComandaInternal>) =>
    trackCheckoutPrint({items:args[1].items,tableId:args[1].table?.id,orderId:args[1].orderNumber,reason:'COMANDA'}, ()=>runPrintTask(`comanda:${JSON.stringify(args[1])}`, 'Comanda', () => printComandaInternal(...args)));
export const printCashMovementReceipt = (...args: Parameters<typeof printCashMovementReceiptInternal>) =>
    runPrintTask(`cash-movement:${args[0].id}`, 'Comprobante de entrada/salida', () => printCashMovementReceiptInternal(...args));
